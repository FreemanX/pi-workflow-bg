// pi-workflow-bg engine: process-wide Hub state (shared across /reload through the Symbol.for key) and the
// background-run lifecycle — startRun/finish, per-agent notices, deadline timers, notify normalization and
// result records. It never touches a runtime's pi/ctx, so runs survive /reload and in-process session switches
// (/new, /resume, /fork); messages produced while no runtime is bound wait in the Hub's outbox.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { agentDir, resolveChildResources } from "./allowlist.ts";
import { fmtContext, msUntilCheckin } from "./context.mjs";
import { loadRoles, withRolesPreamble, type FlavorContext } from "./roles.ts";
import { childRunnerClass, CONTEXT_MARKER, USAGE_MARKER } from "./runner.ts";
import { cacheDir, removeRunSessions, takeWarnings } from "./sessions.mjs";
import { parseWorkflowScript, runWorkflow } from "./runtime/workflow.ts";
import { resolveDefaultModel, resolveFlavorModels, resolveModel, sessionModelOf } from "./flavors.mjs";
import { maxConcurrentRuns } from "./limits.mjs";

export const OUT_DIR = cacheDir();
const MAX_RETAINED_FINISHED_RUNS = 100;
const MAX_INLINE = 30_000;
/** An agent with no progress event for this long is flagged in the deadline notice (a long bash command also looks like this). */
const STALL_MS = 5 * 60_000;
/** notify:"agent": completions within this window share one message; each output is capped. */
const AGENT_FLUSH_MS = 2_000;
const MAX_AGENT_INLINE = 8_000;
const DEDUPE_MIN_CHARS = 200;
export const DEFAULT_MODEL_SENTINEL = "__WORKFLOW_BG_DEFAULT__";
export { sessionModelOf, resolveDefaultModel, resolveModel, resolveFlavorModels };
export const DEFAULT_EFFORT = "medium";
/** Effectively no agent timeout (the largest non-overflowing setTimeout delay). */
export const NO_AGENT_TIMEOUT_MS = 2 ** 31 - 1;
/** A finished run stays visible in the panel (and keeps its colour reserved) this long. */
export const LINGER_MS = 20_000;
// One distinct border colour per concurrent run up to the default 8-run limit; higher limits reuse colours.
// Hues checked distinct in the dark and light themes.
export const RUN_COLORS = ["border", "syntaxString", "syntaxType", "syntaxFunction", "syntaxNumber", "syntaxVariable", "thinkingHigh", "thinkingXhigh"] as const;

// ---------------------------------------------------------------- process-wide state

export interface AgentRow {
  label: string; phase?: string; state: "running" | "done" | "failed"; activity?: string; error?: string;
  model?: string; effort?: string; startedAt: number; lastProgressAt: number; endedAt?: number;
  /** Additive per-turn token usage (input + output + cacheRead per turn, summed over turns). */
  usage?: { input: number; output: number; cacheRead: number };
  /** Latest context-window reading (refreshed after every turn_end via get_session_stats; cleared
   *  to undefined when the child reports null, so the panel shows `ctx -`).
   *  Finished agents keep the last known value. */
  context?: { tokens: number; window: number; percent: number };
  /** Last successful output, capped at MAX_AGENT_INLINE, so finish() can list completed work on stop. */
  output?: string;
}
export interface Run {
  id: string;
  color?: number;
  name: string;
  cwd: string;
  origin: { id: string; label: string }; // the session that started the run
  startedAt: number;
  endedAt?: number;
  state: "running" | "done" | "failed" | "cancelled";
  phase?: string;
  agents: Map<number, AgentRow>;
  logs: string[];
  abort: AbortController;
  file: string;
  checkinMs: number;
  notify: "run" | "agent" | string[];
  /** stop (default) aborts the run on the first agent failure; continue keeps the null behaviour. */
  onAgentFailure: "stop" | "continue";
  /** First genuine agent failure (error or timeout) that stopped the run. */
  stopReason?: { label: string; error: string; elapsedMs: number; lastActivity?: string };
  delivered?: Record<string, string>;
  pendingEnds: string[]; // per-agent notices awaiting the coalesced flush (notify "agent" or a label list)
  flushTimer?: ReturnType<typeof setTimeout>;
  checkinTimer?: ReturnType<typeof setTimeout>;
  /** Epoch ms of the next periodic check-in (set every time the timer is armed; cleared in
   *  finish()). Unset while a wait:true run has not detached (it has no timer): no countdown.
   *  A plain timestamp, not a second timer. */
  nextCheckinAt?: number;
  /** Count of check-in notices fired for this run (notice text only, not a timer). */
  checkinCount?: number;
  /** Blocking mode: resolve in the same tool call instead of emitting a follow-up. */
  wait?: boolean; // a blocking (wait: true) run: resolves in the tool call, never as a follow-up
  completion?: Promise<string>; // wait runs only
  settleCompletion?: (ok: boolean, text: string) => void; // wait runs only
  /** The agent-shape sessionKey that started this run (only for agent-shape runs). */
  agentSessionKey?: string;
}
export interface UsageReport {
  originId: string;
  kind: string;
  provider: string;
  model: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
    reasoning?: number;
    imageOutput?: number;
    totalTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
      totalFromProvider?: boolean;
    };
  };
  note?: string;
}
export interface Outbound { customType: string; content: string; details: { runId: string; originId: string; originLabel: string } & Record<string, unknown> }
export interface Sink { deliver(m: Outbound): void; changed(): void; recordUsage?(u: UsageReport): void }
/**
 * Cross-version contract: a /reload may load newer code while runs started by older code finish,
 * and both touch these objects. Change Hub, Run and AgentRow only additively.
 */
export interface Hub { runs: Map<string, Run>; outbox: Outbound[]; sink?: Sink }
export const hub: Hub = ((globalThis as any)[Symbol.for("pi-workflow-bg.hub")] ??= { runs: new Map(), outbox: [] });

export const isVisible = (r: Run, now = Date.now()) => r.state === "running" || (r.endedAt !== undefined && now - r.endedAt < LINGER_MS);
export const visibleRuns = () => [...hub.runs.values()].filter((r) => isVisible(r));
export const emit = (m: Outbound) => (hub.sink ? hub.sink.deliver(m) : hub.outbox.push(m));
export const changed = () => hub.sink?.changed();
export const out = (run: Run, customType: string, content: string, extra: Record<string, unknown> = {}): Outbound => ({
  customType, content, details: { runId: run.id, originId: run.origin.id, originLabel: run.origin.label, ...extra },
});

// ---------------------------------------------------------------- engine

export const ago = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60_000).toFixed(1)}m`);

/** Total tokens counted like pi's footer: input + output + cacheRead (cache hit); cacheWrite is not counted. */
export const tokensOf = (u: { input: number; output: number; cacheRead: number }) => u.input + u.output + u.cacheRead;

export function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 1e6) return `${(n / 1e3).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

/** Last `/` segment of a provider-qualified model, or "" when unset. Shared by the panel and /wfbg-usage. */
export const shortModel = (model?: string): string => (model ?? "").split("/").pop() ?? "";

/** `<effort>:<model>` for an agent; the known half when only one is set, "-" when neither is. */
export function modelLabel(a: { model?: string; effort?: string }): string {
  const short = shortModel(a.model);
  if (a.effort && short) return `${a.effort}:${short}`;
  return a.effort || short || "-";
}

export function counts(r: Run): { running: number; done: number; failed: number } {
  let running = 0, done = 0, failed = 0;
  for (const a of r.agents.values()) a.state === "running" ? running++ : a.state === "done" ? done++ : failed++;
  return { running, done, failed };
}

export function summary(r: Run): string {
  const c = counts(r);
  return `${r.name} [${r.id}] ${r.state} · ${ago((r.endedAt ?? Date.now()) - r.startedAt)}${checkinCountdown(r)} · agents ${c.running} running, ${c.done} done, ${c.failed} failed${r.phase ? ` · phase: ${r.phase}` : ""}`;
}

/** ` · next check-in in <ago>` for a running run with an armed timer, else "". Finished runs keep
 *  their plain elapsed time; a wait:true run that has not detached has no timer, so no countdown. */
export function checkinCountdown(r: Run, now = Date.now()): string {
  if (r.state !== "running") return "";
  const ms = msUntilCheckin(r.nextCheckinAt, now);
  return ms === undefined ? "" : ` · next check-in in ${ago(ms)}`;
}

/** Per-agent snapshot shared by workflow_bg_status and deadline messages. */
export function describe(r: Run): string {
  const now = Date.now();
  const agents = [...r.agents.values()].map((a) => {
    const tok = a.usage ? ` · ${fmtTokens(tokensOf(a.usage))} tokens` : "";
    const ctx = a.state === "running" ? ` · ctx ${fmtContext(a.context)}` : "";
    const base = `  - ${a.label}${a.phase ? ` (${a.phase})` : ""}: ${a.state} ${ago((a.endedAt ?? now) - a.startedAt)}`;
    if (a.state !== "running") return `${base}${a.error ? ` — ${a.error}` : ""}${tok}`;
    const idle = now - a.lastProgressAt;
    return `${base} — ${a.activity ?? "starting"} (last progress ${ago(idle)} ago)${idle >= STALL_MS ? "  ⚠ no progress ≥ 5m" : ""}${tok}${ctx}`;
  });
  return [summary(r), ...agents, ...(r.logs.length ? [`  logs: ${r.logs.slice(-5).join(" | ")}`] : [])].join("\n");
}

export function wantsNotice(run: Run, label: string): boolean {
  if (run.notify === "agent") return true;
  if (run.notify === "run") return false;
  if (!Array.isArray(run.notify)) return false;
  return run.notify.some((p) => {
    const re = new RegExp("^" + p.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    return re.test(label);
  });
}

/**
 * Normalize `notify` at the tool boundary. Models often serialize the label list: as a JSON string, as
 * "a, b", or (after pi's schema coercion) as a one-element array holding that string. Accept those forms;
 * reject anything else loudly instead of silently changing what the caller asked for.
 */
export function normalizeNotify(n: unknown): Run["notify"] {
  if (n === undefined || n === "run" || n === "agent") return n ?? "run";
  const labels = (Array.isArray(n) ? n : [n]).flatMap(splitLabels);
  if (labels.length === 0) throw new Error(`workflow_bg: notify list is empty: ${JSON.stringify(n)}`);
  // A keyword wrapped in a list (models send '["agent"]') means the keyword; mixing it with labels is ambiguous.
  const keyword = labels.find((l) => l === "run" || l === "agent");
  if (keyword && labels.length === 1) return keyword as "run" | "agent";
  if (keyword) throw new Error(`workflow_bg: notify mixes "${keyword}" with agent labels: ${JSON.stringify(n)}`);
  return labels;
}

export function splitLabels(x: unknown): string[] {
  const bad = () => new Error(`workflow_bg: notify must be "run", "agent" or a list of agent labels (\`*\` wildcards); got ${JSON.stringify(x)}`);
  if (typeof x !== "string") throw bad();
  const s = x.trim();
  if (!s.startsWith("[") && !s.startsWith("{")) return s.split(",").map((p) => p.trim()).filter(Boolean); // JSON-looking must be a list
  let parsed: unknown;
  try { parsed = JSON.parse(s); } catch { throw bad(); }
  if (!Array.isArray(parsed)) throw bad();
  return parsed.flatMap(splitLabels);
}

/** Plain-object test that works across realms: workflow scripts run in a node:vm context, so their objects
 *  have that context's Object.prototype, not ours. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

export function dedupe(value: unknown, delivered: Record<string, string>): { value: unknown; replaced: number } {
  let replaced = 0;
  const walk = (v: unknown): unknown => {
    let key: string;
    try { key = JSON.stringify(v) ?? ""; } catch { return v; }
    const label = delivered[key];
    if (label !== undefined) { replaced++; return `‹delivered earlier: ${label}›`; }
    if (Array.isArray(v)) return v.map(walk);
    if (isPlainObject(v)) {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) o[k] = walk(val);
      return o;
    }
    return v;
  };
  return { value: walk(value), replaced };
}

export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.WFBG_CHILD; // never inherited by children
  env.PI_CHILD_AGENT = "1";
  return env;
}

export interface StartSpec {
  script: string; cwd: string; origin: Run["origin"]; checkinMs: number; notify: Run["notify"]; wait: boolean;
  args?: unknown; concurrency?: number; model?: string; effort?: string; timeoutSeconds?: number;
  onAgentFailure?: Run["onAgentFailure"]; agentSessionKey?: string;
  /** Current session model provider/id (index.ts passes ctx.model); the default when no model is pinned. */
  sessionModel?: string;
  /** Resolved flavor data (or the load error) from the launch site; embedded in the preamble. */
  flavor?: FlavorContext;
}

/** Script-format reference: single source of truth for the tool description and invalid-script errors. */
export const SCRIPT_FORMAT = [
  "Shape (placeholders, not runnable code):",
  "  export const meta = { name: '<name>', description: '<what it does>' };",
  "  const <out> = await parallel([() => agent('<read-only task>', { role: '<role>' }), () => agent('<read-only task>', { label: '<label>' })]);",
  "  return { <compact summary> };",
  "meta: required name, description; optional whenToUse, phases: [{ title: '<title>' }]. Only meta is exported; the rest is plain top-level code (await is fine), no wrapper function.",
  "Globals: agent(prompt, { label, role, sessionKey, model, effort, schema, timeoutSeconds, phase }), parallel([() => agent(...)]) (functions, not promises),",
  "pipeline(items, ...stages), phase(title), log(msg), args, cwd, pick(step), runKey(name), flavorInfo.",
  "No imports/require/fs. Date.now/new Date/Math.random/performance are unavailable (deterministic runs only).",
].join("\n");

/**
 * Early validation so an invalid script fails the workflow_bg tool call itself (isError) instead of
 * starting a run that fails one turn later. Never runs anything: the meta is parsed exactly as
 * the runtime parses it, and the body is only compiled the way the runtime wraps it.
 */
export function validateScript(
  script: string,
  parseWorkflowScript: (script: string) => { meta: { name: string }; body: string },
): { meta: { name: string }; body: string } {
  try {
    const parsed = parseWorkflowScript(script);
    const { meta, body } = parsed;
    // Models often write `export default async function () {...}` (the ES-module habit): say exactly what to change.
    if (/^\s*export\s+(default\b|async\b|function\b|const\b|let\b|var\b|class\b|\{)/m.test(body)) {
      throw new Error("only `export const meta` may use export: write the rest as plain top-level code (await is fine) and end with `return …`; no `export default`, no wrapper function");
    }
    const wrapped = "(async () => {\n" + body + "\n})()";
    new vm.Script(wrapped, { filename: (meta.name || "workflow") + ".js" });
    // Under pi's runtime (Bun), node:vm defers compilation to run time, so construction alone does
    // not surface syntax errors (in pi, new vm.Script never throws, vm.compileFunction does;
    // Node's vm would throw at construction). Compile the same source eagerly without running it.
    vm.compileFunction(wrapped);
    return parsed;
  } catch (error) {
    throw new Error("Invalid workflow script: " + (error instanceof Error ? error.message : String(error)) + "\n" + SCRIPT_FORMAT);
  }
}

export async function startRun(spec: StartSpec): Promise<{ run: Run; sharing: Run[]; skipped: string[] }> {
  const maxRuns = maxConcurrentRuns();
  const ChildRunner = await childRunnerClass();
  // Resolve the allowlist before registering the run: a bad children.json fails the tool
  // call instead of leaving a zombie run. (buildArgs re-resolves per child, so edits
  // apply without /reload.)
  const { skipped } = resolveChildResources();
  // Fail an invalid script in the same tool call: no "Started", no run registered, no record file.
  const { meta } = validateScript(spec.script, parseWorkflowScript);
  // Per-run roles snapshot: the same snapshot feeds the script preamble (model/effort defaults,
  // unknown-role errors) and the ChildRunner (body/tools/extensions), so the two cannot disagree.
  const { roles } = loadRoles(agentDir());
  // The preamble needs the run id (runKey) and the launch-resolved flavor map (pick):
  // mint the id here; registration below still assigns the color.
  const runId = randomUUID().slice(0, 8);
  const sessionModel = spec.sessionModel;
  const resolvedFlavor = resolveFlavorModels(spec.flavor, sessionModel);
  const defaultModel = resolveModel(spec.model, sessionModel);
  const script = withRolesPreamble(spec.script, parseWorkflowScript, roles,
    { runId, ctx: resolvedFlavor ?? { error: "flavor data unavailable for this run" } });
  // No await below this point until the run is registered: check-and-register must be atomic,
  // or parallel calls in one batch all pass the limit check.
  const active = [...hub.runs.values()].filter((r) => r.state === "running");
  if (active.length >= maxRuns) {
    throw new Error(
      `workflow_bg: ${active.length} runs are already active (limit ${maxRuns}): ` +
        active.map((r) => `${r.name} [${r.id}]`).join(", ") +
        ". Wait for one to finish (its result arrives as a follow-up) or cancel one with workflow_bg_cancel, then retry.",
    );
  }
  if (!existsSync(spec.cwd)) throw new Error(`workflow_bg: cwd does not exist: ${spec.cwd}`);
  const outDir = cacheDir();
  mkdirSync(outDir, { recursive: true });
  const id = runId;
  const usedColors = new Set([...hub.runs.values()].filter((r) => isVisible(r)).map((r) => r.color));
  let color = RUN_COLORS.findIndex((_, i) => !usedColors.has(i));
  if (color === -1) color = hub.runs.size % RUN_COLORS.length;
  const run: Run = {
    id, color, name: meta.name.trim() || "workflow", cwd: spec.cwd, origin: spec.origin,
    startedAt: Date.now(), state: "running", agents: new Map(), logs: [], abort: new AbortController(),
    file: join(outDir, `${id}.json`), checkinMs: spec.checkinMs, notify: spec.notify, pendingEnds: [],
    wait: spec.wait, onAgentFailure: spec.onAgentFailure ?? "stop",
    ...(spec.agentSessionKey ? { agentSessionKey: spec.agentSessionKey } : {}),
  };
  if (run.wait) {
    run.completion = new Promise<string>((resolve, reject) => {
      run.settleCompletion = (ok, text) => (ok ? resolve(text) : reject(new Error(text)));
    });
  }
  const agent = new ChildRunner({ cwd: spec.cwd, defaultModel: defaultModel, env: childEnv() });
  (agent as { roles?: unknown }).roles = roles;
  (agent as { onWarning?: (msg: string) => void }).onWarning = (msg: string) => {
    run.logs.push(msg);
    if (run.logs.length > 200) run.logs.shift();
  };
  hub.runs.set(id, run);
  if (!spec.wait) armCheckin(run); // wait runs resolve in the same tool call: no deadline

  runWorkflow(script, {
    cwd: spec.cwd,
    args: spec.args,
    signal: run.abort.signal,
    concurrency: spec.concurrency,
    defaultModel: defaultModel,
    defaultEffort: spec.effort ?? DEFAULT_EFFORT,
    defaultTimeoutSeconds: spec.timeoutSeconds,
    // No default agent timeout. The runtime falls back to 600 s and RpcWorkflowAgent always arms
    // setTimeout(timeoutMs); 2**31 - 1 ms (~24.8 days) is the largest delay that does not overflow to
    // an immediate fire, i.e. effectively none. A per-agent or run timeoutSeconds still wins. Hung runs
    // are handled by the deadline notice, stuck detection and workflow_bg_cancel.
    timeoutMs: NO_AGENT_TIMEOUT_MS,
    agent,
    onLog: (m: string) => { run.logs.push(m); if (run.logs.length > 200) run.logs.shift(); },
    onPhase: (t: string) => { run.phase = t; changed(); },
    onAgentStart: (e: any) => {
      run.agents.set(e.runId, { label: e.label, phase: e.phase, state: "running", model: e.model, effort: e.effort, startedAt: Date.now(), lastProgressAt: Date.now() });
      changed();
    },
    onAgentProgress: (e: any) => {
      const a = run.agents.get(e.runId);
      if (!a) return;
      a.lastProgressAt = Date.now();
      // Context events arrive as an activity string (see CONTEXT_MARKER in runner.ts): store the
      // latest reading, or clear it back to unknown when the child reports null.
      if (typeof e.activity === "string" && e.activity.startsWith(CONTEXT_MARKER)) {
        try {
          const c = JSON.parse(e.activity.slice(CONTEXT_MARKER.length));
          if (c === null) a.context = undefined;
          else {
            const tokens = Number(c.tokens), window = Number(c.window), percent = Number(c.percent);
            if (Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(window) && window > 0 && Number.isFinite(percent) && percent >= 0) {
              a.context = { tokens, window, percent };
            }
          }
        } catch { /* malformed context marker: ignore, progress time already updated */ }
        return;
      }
      // Usage events arrive as an activity string (see USAGE_MARKER in runner.ts): accumulate them
      // without touching the displayed activity, and forward full records to Pi's session usage ledger.
      if (typeof e.activity === "string" && e.activity.startsWith(USAGE_MARKER)) {
        try {
          const u = JSON.parse(e.activity.slice(USAGE_MARKER.length));
          const add = { input: Number(u.input) || 0, output: Number(u.output) || 0, cacheRead: Number(u.cacheRead) || 0 };
          a.usage = {
            input: (a.usage?.input ?? 0) + add.input,
            output: (a.usage?.output ?? 0) + add.output,
            cacheRead: (a.usage?.cacheRead ?? 0) + add.cacheRead,
          };
          if (typeof u.provider === "string" && u.provider && typeof u.model === "string" && u.model && u.cost && typeof u.cost === "object") {
            const cacheWrite = Number(u.cacheWrite) || 0;
            const totalTokens = Number(u.totalTokens) || (add.input + add.output + add.cacheRead + cacheWrite);
            hub.sink?.recordUsage?.({
              originId: run.origin.id,
              kind: "subagent",
              provider: u.provider,
              model: u.model,
              usage: {
                input: add.input,
                output: add.output,
                cacheRead: add.cacheRead,
                cacheWrite,
                totalTokens,
                cost: {
                  input: Number(u.cost.input) || 0,
                  output: Number(u.cost.output) || 0,
                  cacheRead: Number(u.cost.cacheRead) || 0,
                  cacheWrite: Number(u.cost.cacheWrite) || 0,
                  total: Number(u.cost.total) || 0,
                  ...(typeof u.cost.totalFromProvider === "boolean" ? { totalFromProvider: u.cost.totalFromProvider } : {}),
                },
                ...(typeof u.cacheWrite1h === "number" ? { cacheWrite1h: u.cacheWrite1h } : {}),
                ...(typeof u.reasoning === "number" ? { reasoning: u.reasoning } : {}),
                ...(typeof u.imageOutput === "number" ? { imageOutput: u.imageOutput } : {}),
              },
              note: `${run.name}:${a.label}`,
            });
          }
        } catch { /* malformed usage marker: ignore, progress time already updated */ }
        return;
      }
      a.activity = e.activity;
    },
    onAgentEnd: (e: any) => {
      const a = run.agents.get(e.runId);
      if (a) {
        a.state = e.error ? "failed" : "done"; a.error = e.error; a.endedAt = Date.now();
        if (!e.error) {
          try {
            const body = typeof e.result === "string" ? e.result : JSON.stringify(e.result, null, 2);
            a.output = body.length > MAX_AGENT_INLINE ? `${body.slice(0, MAX_AGENT_INLINE)}\n… [truncated]` : body;
          } catch { /* unserializable result: leave output unset */ }
        }
      }
      // A genuine agent failure (error or timeout) always arrives here with e.error; an aborted
      // signal rethrows WITHOUT onAgentEnd, so this is never a user or manager cancel. When the
      // abort is already set and no stop is recorded, the user cancelled first: keep the cancel.
      if (e.error && run.state === "running" && run.endedAt === undefined && !run.abort.signal.aborted) {
        if ((run.onAgentFailure ?? "stop") === "stop") {
          if (!run.stopReason) {
            const now = Date.now();
            run.stopReason = {
              label: e.label, error: e.error,
              elapsedMs: a ? now - a.startedAt : now - run.startedAt,
              ...(a?.activity !== undefined ? { lastActivity: a.activity } : {}),
            };
            try { run.abort.abort(); } catch { /* never throw from the callback */ }
          }
          // No separate failure notice: the final STOPPED message is the escalation.
          changed();
          return;
        }
        emit(out(run, "pi-workflow-bg-agent-failed",
          `Workflow ${run.name} [${run.id}]: agent "${e.label}" failed: ${e.error}. ` +
          `The run continues (on_agent_failure: "continue"); the script receives null for it.`));
        if (wantsNotice(run, e.label)) queueAgentNotice(run, e);
        changed();
        return;
      }
      if (wantsNotice(run, e.label)) queueAgentNotice(run, e);
      changed();
    },
  }).then(
    (res: any) => finish(run, "done", res, undefined),
    (err: unknown) => finish(run, run.abort.signal.aborted ? "cancelled" : "failed", undefined, err instanceof Error ? err.message : String(err)),
  );
  changed();
  return { run, sharing: active.filter((r) => r.cwd === spec.cwd), skipped };
}

export function sessionHint(run: Run): string {
  const k = run.agentSessionKey;
  return k ? `\nThis agent's conversation is saved under sessionKey "${k}": continue it with agent.sessionKey "${k}" (or in a script's agent() options).` : "";
}

/** Bound hub.runs in long-lived processes: evict oldest non-visible finished runs past the cap. */
function pruneFinishedRuns(now = Date.now()): void {
  const expired = [...hub.runs.values()].filter((r) => !isVisible(r, now));
  if (expired.length <= MAX_RETAINED_FINISHED_RUNS) return;
  expired.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
  for (const r of expired.slice(0, expired.length - MAX_RETAINED_FINISHED_RUNS)) hub.runs.delete(r.id);
}

export function finish(run: Run, state: Run["state"], res: any, error?: string) {
  if (run.endedAt !== undefined) return; // exactly one completion message per run
  if (run.stopReason) state = "failed"; // a stopped run reports failed even though its abort is set
  run.state = state;
  run.endedAt = Date.now();
  // Run-owned sessions (keys "r<runId>-..."): every terminal path funnels through finish(), so
  // one call here covers done/failed/cancelled/agent-failed/engine-error. Cancel lands here only
  // after runWorkflow settles, i.e. after the aborted children are gone. Failures are recorded
  // on the run log (they land in the record file); leftovers age out via the startup sweep.
  try { removeRunSessions(run.id); } catch (err) { run.logs.push(`session cleanup failed: ${err instanceof Error ? err.message : String(err)}`); }
  for (const w of takeWarnings(run.id)) run.logs.push(w); // queued releaseSessionLock failures for this run
  clearTimeout(run.checkinTimer);
  run.nextCheckinAt = undefined; // no countdown after the end
  // Agents killed with the run never emit an end event; close them out so counts are truthful.
  for (const a of run.agents.values()) {
    if (a.state === "running") { a.state = "failed"; a.error = state === "cancelled" ? "cancelled with the run" : `run ${state}`; a.endedAt = run.endedAt; }
  }
  flushAgentNotices(run); // per-agent notices always precede the final result
  const failedAgents = [...run.agents.values()].filter((a) => a.state === "failed").map((a) => `${a.label}: ${a.error}`);
  const agents = [...run.agents.values()].map((a) => ({
    label: a.label, state: a.state, model: a.model, effort: a.effort,
    startedAt: a.startedAt, endedAt: a.endedAt ?? run.endedAt!,
    durationMs: (a.endedAt ?? run.endedAt!) - a.startedAt, error: a.error,
    usage: a.usage, tokens: a.usage ? tokensOf(a.usage) : 0, context: a.context,
    output: a.output,
  }));
  const tokens = agents.reduce((sum, a) => sum + a.tokens, 0);
  const stopError = run.stopReason ? `agent "${run.stopReason.label}" failed: ${run.stopReason.error}` : undefined;
  const record = {
    id: run.id, name: run.name, cwd: run.cwd, origin: run.origin, notify: run.notify, onAgentFailure: run.onAgentFailure ?? "stop",
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    state, error: stopError ?? error, startedAt: run.startedAt, endedAt: run.endedAt, durationMs: run.endedAt - run.startedAt,
    result: res?.result, agentCount: res?.agentCount, agents, failedAgents, logs: run.logs, tokens,
  };
  try { writeFileSync(run.file, JSON.stringify(record, null, 2)); } catch { /* best effort */ }
  pruneFinishedRuns(run.endedAt);
  if (run.stopReason) {
    const stop = run.stopReason;
    const header = `Workflow ${run.name} [${run.id}] STOPPED: agent "${stop.label}" failed after ${ago(stop.elapsedMs)}: ${stop.error}`;
    const doneAgents = [...run.agents.values()].filter((a) => a.state === "done");
    // List completed outputs, reusing dedupe so outputs already delivered as notices become references.
    const completedObj: Record<string, unknown> = {};
    for (const a of doneAgents) completedObj[a.label] = a.output ?? "(no output)";
    let completedLines: string[];
    try {
      const { value: dedupedCompleted } = dedupe(completedObj, run.delivered ?? {});
      const obj = (dedupedCompleted as Record<string, unknown>) ?? {};
      const deliveredLabels = new Set(Object.values(run.delivered ?? {}));
      completedLines = doneAgents.map((a) => {
        const v = (obj as Record<string, unknown>)[a.label];
        const shown = v !== undefined ? String(v) : (a.output ?? "(no output)");
        if (!shown.includes("‹delivered earlier") && deliveredLabels.has(a.label)) {
          return `- ${a.label}: ‹delivered earlier: ${a.label}›`;
        }
        return `- ${a.label}: ${shown}`;
      });
    } catch {
      completedLines = doneAgents.map((a) => `- ${a.label}: ${a.output ?? "(no output)"}`);
    }
    const completedSection = doneAgents.length ? `Completed before the failure:\n${completedLines.join("\n")}` : `Completed before the failure: (none)`;
    const text =
      `${header}\nRemaining steps were cancelled so nothing runs on a bad input.\n${completedSection}\n` +
      `Decide: fix the instructions and start a new run for the remaining steps (reuse the completed outputs above), retry, or ask the user.` +
      `${tokens > 0 ? ` (${fmtTokens(tokens)} tokens used)` : ""}${failedAgents.length ? `\nFailed agents:\n- ${failedAgents.join("\n- ")}` : ""}${sessionHint(run)}`;
    changed();
    if (run.wait) {
      run.settleCompletion?.(false, text);
      return;
    }
    emit(out(run, "pi-workflow-bg-result", text, { file: run.file, state }));
    return;
  }
  const { value: deduped, replaced } = dedupe(res?.result ?? { error }, run.delivered ?? {});
  const body = JSON.stringify(deduped, null, 2);
  const inline = body.length > MAX_INLINE ? `${body.slice(0, MAX_INLINE)}\n… [truncated; full result in ${run.file}]` : body;
  const header = `${run.wait ? "Workflow" : "Background workflow"} finished: ${summary(run)}${tokens > 0 ? ` · ${fmtTokens(tokens)} tokens` : ""}${error ? `\nError: ${error}` : ""}${failedAgents.length ? `\nFailed agents:\n- ${failedAgents.join("\n- ")}` : ""}${replaced > 0 ? `\n${replaced} output(s) already delivered as agent notices are shown as references; the full result is in ${run.file}.` : ""}`;
  const text = `${header}\n\nResult:\n${inline}${sessionHint(run)}`;
  changed();
  if (run.wait) {
    // A wait run resolves in the same tool call: success returns the final message text,
    // failure or cancel throws it as a tool error. No follow-up is emitted.
    run.settleCompletion?.(state === "done", text);
    return;
  }
  emit(out(run, "pi-workflow-bg-result", text, { file: run.file, state }));
}

export function queueAgentNotice(run: Run, e: { label: string; phase?: string; result: unknown; error?: string }) {
  if (!e.error) {
    let key: string;
    try { key = JSON.stringify(e.result) ?? ""; } catch { key = ""; }
    if (key.length >= DEDUPE_MIN_CHARS) (run.delivered ??= {})[key] = e.label;
  }
  const body = e.error ? `FAILED: ${e.error}` : typeof e.result === "string" ? e.result : JSON.stringify(e.result, null, 2);
  const capped = body.length > MAX_AGENT_INLINE ? `${body.slice(0, MAX_AGENT_INLINE)}\n… [truncated]` : body;
  run.pendingEnds.push(`### ${e.label}${e.phase ? ` (${e.phase})` : ""} — ${e.error ? "failed" : "done"}\n${capped}`);
  run.flushTimer ??= setTimeout(() => flushAgentNotices(run), AGENT_FLUSH_MS);
}

export function flushAgentNotices(run: Run) {
  clearTimeout(run.flushTimer);
  run.flushTimer = undefined;
  if (run.pendingEnds.length === 0) return;
  const items = run.pendingEnds.splice(0);
  const tail = run.state === "running" ? "\n\nThe run continues; act on these results now if useful. The final run result arrives separately." : "";
  emit(out(run, "pi-workflow-bg-agent", `Workflow ${run.name} [${run.id}]: ${items.length} sub-agent(s) finished · ${summary(run)}\n\n${items.join("\n\n")}${tail}`));
}

/** Periodic mandatory check-in: fires every checkinMs while the run is running; the SAME timer
 *  re-arms after each notice for the current interval (changed only via workflow_bg_checkin).
 *  It stops when the run ends or is cancelled (finish() clears it). The longest silence
 *  between notices is 3000 s (50 minutes) by construction. */
export function armCheckin(run: Run) {
  clearTimeout(run.checkinTimer);
  run.nextCheckinAt = Date.now() + run.checkinMs;
  run.checkinTimer = setTimeout(() => {
    if (run.state !== "running") return;
    // BEFORE the notice: the embedded describe() snapshot must show the NEXT check-in (about one
    // interval away), never "0s" or a past time. The re-arm at the end refreshes it again.
    run.nextCheckinAt = Date.now() + run.checkinMs;
    run.checkinCount = (run.checkinCount ?? 0) + 1;
    const elapsed = Date.now() - run.startedAt;
    const factor = (elapsed / run.checkinMs).toFixed(1);
    emit(out(run, "pi-workflow-bg-checkin",
      `Workflow deadline: ${run.name} [${run.id}] is still running after ${ago(elapsed)} ` +
        `(${factor}× your ${ago(run.checkinMs)} deadline, i.e. your expected duration).\n${describe(run)}\n\n` +
        `Check-in ${run.checkinCount} (every ${ago(run.checkinMs)} while this run continues; ` +
        `the longest gap between check-ins is 50 minutes).\n` +
        `Decide now: if the agents are progressing, do nothing: the next check-in comes in ${ago(run.checkinMs)}, ` +
        `and you will still hear when it finishes or fails. ` +
        `To change the rhythm, call workflow_bg_checkin { runId: "${run.id}", seconds: <30..3000 from now> }. ` +
        `If it is stuck, looping or off-task, stop it with workflow_bg_cancel { runId: "${run.id}" } and start a new run with tighter instructions; cancelling loses only in-flight work.`));
    if (run.state === "running") armCheckin(run);
  }, run.checkinMs);
}
