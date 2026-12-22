// pi-workflow-bg runner: the ChildRunner that shapes every workflow child process.
//
// ChildRunner extends the runtime's RpcWorkflowAgent (./runtime) with real method
// overrides (the base marks buildArgs/progressFor protected for exactly this): run() strips the
// role/sessionKey envelope the script preamble smuggles into the prompt, serializes concurrent
// calls sharing a sessionKey through a per-key lock file, then runs; buildArgs routes a keyed
// call at the key's session file (--session instead of --no-session), so only the file persists
// between calls. Plus --no-extensions and the resolved allowlist (-e ...), the child runtime
// extension (orphan reaper), and --skill for each resolved skill (currently none: package skills
// load under --no-extensions, see allowlist.ts), plus the role's body/extensions/tools.
// Super's --extension (the per-run structured output) and every other arg are kept.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isWorkflowBgPath, resolveChildResources } from "./allowlist.ts";
import { parseContextUsage } from "./context.mjs";
import { ENVELOPE_PREFIX, type Role } from "./roles.ts";
import { RpcWorkflowAgent } from "./runtime/rpc-agent.ts";
import { STRUCTURED_OUTPUT_TOOL_NAME } from "./runtime/structured-output.ts";
import {
  SESSION_KEY_RE,
  acquireSessionLock,
  releaseSessionLock,
  sessionFile,
  sessionsDir,
  sweepOnce,
} from "./sessions.mjs";

// Under pi's loader import.meta.dir is "/data:text", so module-relative files must go
// through fileURLToPath(new URL(...)).
const CHILD_RUNTIME = fileURLToPath(new URL("./child-runtime.ts", import.meta.url));

/** Constant system-prompt line appended to every workflow child so it knows it cannot prompt the user. */
export const WORKFLOW_CHILD_LINE = "You are a workflow child started by pi-workflow-bg: you cannot ask the user; report blocked instead.";

/**
 * Marker prefix for per-turn token usage smuggled through the progress channel.
 *
 * Coupling: the runtime's runWorkflow forwards only `activity` (a string) to the engine's
 * onAgentProgress together with the agent's runId, so the runner wraps opts.onProgress: an event
 * carrying `usage` (produced by our progressFor override below) is re-emitted as
 * `{ activity: USAGE_MARKER + JSON.stringify(usage) }`, and the engine parses it back. No id
 * mapping is needed because runId travels with the activity.
 */
export const USAGE_MARKER = "\u0000wfbg-usage:";
/**
 * Marker prefix for context-window usage smuggled through the same progress channel: after every
 * turn_end the runtime's onTurnEnd hook fires get_session_stats over the child RPC channel, and
 * the response (parsed by progressFor below) is re-emitted as
 * `{ activity: CONTEXT_MARKER + JSON.stringify(context) }`, with `null` meaning the reading was
 * cleared (when the child reports null tokens/percent). The engine parses it back into
 * agent.context. Failures and missing fields never emit: the last known value simply stays.
 */
export const CONTEXT_MARKER = "\u0000wfbg-context:";

/** Session keys: validated in the preamble; re-checked here so a crafted envelope cannot escape. */
export { SESSION_KEY_RE };

let cached: any;
/**
 * Wrap a run's onProgress so per-turn { usage } events (from our progressFor override) reach the
 * engine through the activity string (see USAGE_MARKER), and { context } events through
 * CONTEXT_MARKER ({ context: null } clears the reading). Everything else passes through
 * untouched.
 */
function wrapUsageProgress(opts: any): any {
  const original = opts?.onProgress;
  if (typeof original !== "function") return opts;
  return { ...opts, onProgress: (ev: any) => {
    if (ev && typeof ev === "object" && ev.usage && typeof ev.usage === "object") {
      original({ activity: USAGE_MARKER + JSON.stringify(ev.usage) });
    } else if (ev && typeof ev === "object" && ev.context !== undefined) {
      original({ activity: CONTEXT_MARKER + JSON.stringify(ev.context ?? null) });
    } else {
      original(ev);
    }
  } };
}

class ChildRunner extends RpcWorkflowAgent {
  /** Optional warning sink bound per run by engine.ts (receives lock-release errors). */
  onWarning?: (msg: string) => void;

  // Context telemetry: after every turn_end the runtime hands us the child's send function;
  // fire get_session_stats over the same RPC channel (fire-and-forget: a throw or a gone child
  // must never fail the run). The response comes back through progressFor below. Works both with --no-session and with a
  // keyed --session file, returning data.contextUsage = { tokens, contextWindow, percent }.
  protected override onTurnEnd(send: (type: string, fields?: Record<string, unknown>) => string): void {
    try { send("get_session_stats"); } catch { /* child gone: keep the last known value */ }
  }

  // turn_end usage: the child's stdout loop consumes message_end itself, but every other event,
  // including turn_end, reaches progressFor, whose result goes to the per-call options.onProgress.
  // turn_end carries the assistant message with provider, model, and usage. Emit it as a { usage }
  // event for the run() wrapper below; a get_session_stats response becomes a { context } event
  // (null when the reading is unavailable); anything else defers to super.
  protected override progressFor(msg: any, turnCount: number): any {
    if (msg?.type === "response" && msg?.command === "get_session_stats") {
      if (msg?.success === false) return undefined; // best effort: keep the last known value
      return { context: parseContextUsage(msg) ?? null };
    }
    const usage = msg?.type === "turn_end" ? msg?.message?.usage : undefined;
    if (usage && typeof usage === "object") {
      const input = Number(usage.input) || 0;
      const output = Number(usage.output) || 0;
      const cacheRead = Number(usage.cacheRead) || 0;
      const cacheWrite = Number(usage.cacheWrite) || 0;
      const totalTokens = Number(usage.totalTokens) || (input + output + cacheRead + cacheWrite);
      const c = usage.cost && typeof usage.cost === "object" ? usage.cost : undefined;
      const cost = {
        input: Number(c?.input) || 0,
        output: Number(c?.output) || 0,
        cacheRead: Number(c?.cacheRead) || 0,
        cacheWrite: Number(c?.cacheWrite) || 0,
        total: Number(c?.total) || 0,
        ...(typeof c?.totalFromProvider === "boolean" ? { totalFromProvider: c.totalFromProvider } : {}),
      };
      const provider = typeof msg?.message?.provider === "string" && msg.message.provider ? msg.message.provider : undefined;
      const model = typeof msg?.message?.model === "string" && msg.message.model ? msg.message.model : undefined;
      return {
        usage: {
          input,
          output,
          cacheRead,
          cacheWrite,
          totalTokens,
          cost,
          ...(typeof usage.cacheWrite1h === "number" ? { cacheWrite1h: usage.cacheWrite1h } : {}),
          ...(typeof usage.reasoning === "number" ? { reasoning: usage.reasoning } : {}),
          ...(typeof usage.imageOutput === "number" ? { imageOutput: usage.imageOutput } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        },
      };
    }
    return super.progressFor(msg, turnCount);
  }

  override async run(prompt: string, opts: any = {}): Promise<any> {
    let sessionKey: string | undefined;
    if (typeof prompt === "string" && prompt.startsWith(ENVELOPE_PREFIX)) {
      const end = prompt.indexOf("\u0000", ENVELOPE_PREFIX.length);
      if (end !== -1) {
        try {
          const parsed: unknown = JSON.parse(prompt.slice(ENVELOPE_PREFIX.length, end));
          const role = (parsed as { role?: unknown } | null)?.role;
          const sk = (parsed as { sessionKey?: unknown } | null)?.sessionKey;
          const hasRole = typeof role === "string";
          // A present-but-unusable sessionKey (a crafted envelope, never the preamble) must fail
          // loudly, never pass through with the envelope bytes left in the prompt.
          if (sk !== undefined && sk !== null && (typeof sk !== "string" || !SESSION_KEY_RE.test(sk))) {
            throw new Error(`invalid sessionKey "${sk}"`);
          }
          const hasKey = typeof sk === "string";
          if (hasRole || hasKey) {
            if (hasRole) (opts as Record<string, unknown>).wfbgRole = role;
            if (hasKey) {
              (opts as Record<string, unknown>).wfbgSessionKey = sk;
              sessionKey = sk as string;
            }
            prompt = prompt.slice(end + 1);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("invalid sessionKey")) throw err;
          // Not our envelope: pass through untouched.
        }
      }
    }
    if (sessionKey === undefined) {
      return super.run(prompt, wrapUsageProgress(opts));
    }
    acquireSessionLock(sessionKey, (opts as Record<string, unknown> | null)?.label);
    // A keyed call continues a conversation: the runtime would prefix "Task label: <label>"
    // (its only use of opts.label, runtime buildPrompt), and a label that differs from the
    // earlier call's made models refuse earlier context ("provided under a different task label").
    // So drop the label line and say plainly that the earlier context belongs to this work.
    delete (opts as Record<string, unknown>).label;
    const continued = "This continues your earlier conversation in this session: its messages, and anything you were asked to remember there, belong to this same work.\n\n" + prompt;
    try {
      return await super.run(continued, wrapUsageProgress(opts));
    } finally {
      // Never throws; a failure other than ENOENT logs to the run log via onWarning (or
      // queues in sessions.mjs when no callback is attached).
      releaseSessionLock(sessionKey, this.onWarning);
    }
  }

  protected override buildArgs(opts: any, workspace: string, structuredPath: string): string[] {
    const args: string[] = super.buildArgs(opts, workspace, structuredPath);
    const sessionKey = (opts as Record<string, unknown> | null)?.wfbgSessionKey;
    if (typeof sessionKey === "string" && sessionKey) {
      // Follow-up: resume the key's session file instead of starting ephemerally.
      // Only the file persists; processes are never kept alive between calls.
      mkdirSync(sessionsDir(), { recursive: true });
      const at = args.indexOf("--no-session");
      if (at !== -1) args.splice(at, 1, "--session", sessionFile(sessionKey));
      else args.push("--session", sessionFile(sessionKey));
    }
    const { extensions, skills } = resolveChildResources();
    args.push("--no-extensions");
    for (const e of extensions) args.push("-e", e);
    args.push("-e", CHILD_RUNTIME);
    for (const s of skills) args.push("--skill", s);
    const roleName = (opts as Record<string, unknown> | null)?.wfbgRole;
    const role = typeof roleName === "string" ? ((this as { roles?: Map<string, Role> }).roles?.get(roleName) as Role | undefined) : undefined;
    if (role) {
      const roleFile = join(workspace, "role.md");
      writeFileSync(roleFile, role.body);
      args.push("--append-system-prompt", roleFile);
      if (role.tools) {
        const tools = [...role.tools];
        // (pi silently ignores a --tools entry that names no tool.)
        // --tools is a strict allowlist over extension tools too: a schema run must keep the
        // structured-output tool or the child cannot return its result.
        if (opts.schema && !tools.includes(STRUCTURED_OUTPUT_TOOL_NAME)) tools.push(STRUCTURED_OUTPUT_TOOL_NAME);
        args.push("--tools", tools.join(","));
      }
      for (const ext of role.extensions ?? []) {
        if (!existsSync(ext)) throw new Error(`role "${roleName}": extension not found: ${ext}`);
        if (isWorkflowBgPath(ext)) throw new Error(`role "${roleName}": pi-workflow-bg cannot load in a workflow child: ${ext}`);
        args.push("-e", ext);
      }
    }
    // Every child is told it is a workflow child so it reports blocked instead of asking the user.
    args.push("--append-system-prompt", WORKFLOW_CHILD_LINE);
    return args;
  }
}

export async function childRunnerClass(): Promise<any> {
  // First launch of this process sweeps aged session files and dead-pid locks (once per
  // process: startRun calls this on every launch, sweepOnce no-ops after the first). The flag
  // flip is synchronous, so concurrent first launches still sweep only once. Never throws.
  sweepOnce();
  if (cached) return cached;
  cached = ChildRunner;
  return cached;
}
