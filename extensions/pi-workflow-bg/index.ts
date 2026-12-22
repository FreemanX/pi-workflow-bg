// pi-workflow-bg runtime (the extension default export): the sink, session_start/shutdown hooks, tool_call
// hook (workflow_bg agent model/effort defaults), the /wfbg command, and the four
// workflow_bg* tools. Run lifecycle and hub state live in engine.ts, panel rendering in panel.ts.
// Child isolation: children load child-runtime.ts directly via `-e` (never this file), get
// PI_CHILD_AGENT=1 in their env, and workflow_bg refuses to start inside a child (defense in depth).
import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./allowlist.ts";
import { buildRolesCatalog, loadRoles, type FlavorContext } from "./roles.ts";
import { APPROVAL_REFUSAL, approvalDecision, loadFlavors, resolveDefaultModel, resolveSteps, sessionModelOf } from "./flavors.mjs";
import { checkinSecondsError } from "./deadline.mjs";
import { SESSION_KEY_RE } from "./runner.ts";
import { buildTemplatesCatalog, buildTemplatesList, loadTemplates, resolveTemplate, validateTemplateArgs } from "./templates.ts";
import { buildTemplateDetail, buildUnknownTemplate } from "./template-detail.mjs";
import { DEFAULT_MAX_CONCURRENT_RUNS } from "./limits.mjs";
import { cacheDir } from "./sessions.mjs";
import {
  DEFAULT_EFFORT,
  SCRIPT_FORMAT,
  ago,
  armCheckin,
  describe,
  hub,
  normalizeNotify,
  startRun,
  visibleRuns,
} from "./engine.ts";
import type { Run, Sink } from "./engine.ts";
import { renderPanel } from "./panel.ts";
import { sessionStartMs, usageReport } from "./usage.ts";

export default function workflowBg(pi: ExtensionAPI) {
  let uiCtx: any = null;
  let sessionId = "";
  let expanded = true;
  let widgetOn = false;
  const fromElsewhere = (originId: string, label: string) => (originId !== sessionId ? `[from session ${label}] ` : "");

  const sink: Sink = {
    deliver: (m) =>
      pi.sendMessage(
        { customType: m.customType, content: fromElsewhere(m.details.originId, m.details.originLabel) + m.content, display: true, details: m.details },
        { deliverAs: "followUp", triggerTurn: true },
      ),
    changed: () => panel(),
    recordUsage: (r) => {
      if (r.originId === sessionId && typeof pi.appendUsage === "function") {
        pi.appendUsage({ kind: r.kind, provider: r.provider, model: r.model, usage: r.usage, note: r.note });
      }
    },
  };

  // Live progress panel above the editor while runs are active.
  function panel() {
    if (!uiCtx?.hasUI) return;
    const want = visibleRuns().length > 0;
    if (want && !widgetOn) {
      widgetOn = true;
      uiCtx.ui.setWidget("pi-workflow-bg", (tui: any, theme: any) => {
        const timer = setInterval(() => {
          if (visibleRuns().length === 0) { widgetOn = false; uiCtx?.ui.setWidget("pi-workflow-bg", undefined); return; }
          tui.requestRender();
        }, 1000);
        return { render: (width: number) => renderPanel(width, theme, { expanded, sessionId, uiCwd: uiCtx?.cwd }), invalidate: () => {}, dispose: () => clearInterval(timer) };
      });
    } else if (!want && widgetOn) {
      widgetOn = false;
      uiCtx.ui.setWidget("pi-workflow-bg", undefined);
    }
  }

  // Template list/detail: ONE shared path for all spellings (/wfbg template-list [name],
  // /wfbg-templates [name], /wfbg-template <name>). No name: the table; a name: that
  // template's detail + flowchart; an unknown name: the installed names, never a crash.
  async function showTemplates(name?: string) {
    const { templates, errors } = await loadTemplates(agentDir());
    const want = (name ?? "").trim();
    if (!want) {
      pi.appendEntry("wfbg-templates", { markdown: buildTemplatesList(templates, errors) });
      return;
    }
    const template = templates.get(want);
    pi.appendEntry("wfbg-templates", {
      markdown: template ? buildTemplateDetail(template) : buildUnknownTemplate(want, templates),
    });
  }

  pi.registerCommand("wfbg", {
    description: "Toggle the background-workflow progress panel between expanded and compact; template-list [name] (also /wfbg-templates [name]) lists installed workflow templates or shows one template's details",
    handler: async (_args: string, ctx: any) => {
      const sub = (_args ?? "").trim();
      if (!sub) {
        expanded = !expanded;
        ctx.ui.notify(`pi-workflow-bg panel: ${expanded ? "expanded" : "compact"}`, "info");
        return;
      }
      if (sub === "template-list" || sub.startsWith("template-list ")) {
        await showTemplates(sub.slice("template-list".length).trim() || undefined);
        return;
      }
      ctx.ui.notify("/wfbg [template-list]", "info");
    },
  });

  // Standalone alias: pi's palette suggests command names only, never subcommand args, so the
  // table needs a discoverable top-level spelling. Same handler path as /wfbg template-list.
  pi.registerCommand("wfbg-templates", {
    description: "List installed workflow templates with args and file paths (same as /wfbg template-list); with a name, show that template's details and flowchart",
    handler: async (_args: string) => {
      await showTemplates((_args ?? "").trim() || undefined);
    },
  });

  // Singular spelling of the detail view. Same handler path.
  pi.registerCommand("wfbg-template", {
    description: "Show one workflow template's details and flowchart (or list all when omitted): /wfbg-template [name] (same as /wfbg-templates [name])",
    handler: async (_args: string) => {
      await showTemplates((_args ?? "").trim() || undefined);
    },
  });

  // /wfbg-usage: a transcript entry for the user (a custom entry: rendered, never sent to the model).
  pi.registerEntryRenderer("wfbg-usage", (entry: any) => new Markdown(entry.data?.markdown ?? "", 1, 0, getMarkdownTheme()));
  pi.registerEntryRenderer("wfbg-templates", (entry: any) => new Markdown(entry.data?.markdown ?? "", 1, 0, getMarkdownTheme()));
  pi.registerCommand("wfbg-usage", {
    description: "Token usage of this session's background workflows: per run and total",
    handler: async (_args: string, ctx: any) => {
      const sm = ctx?.sessionManager;
      pi.appendEntry("wfbg-usage", { markdown: usageReport(sm?.getSessionId?.() ?? sessionId, cacheDir(), sessionStartMs(sm)) });
    },
  });

  // The pi-workflow-bg skill (how to delegate well): discovered in every session where this
  // extension loads, including RPC/print hosts that inspect package skills. This hook is the
  // ONLY way the skill loads: package.json declares no pi.skills, because package skills load even
  // under --no-extensions and would reach every workflow child. Children never load this extension
  // (children.json; allowlist.ts drops any path into this package), so they never see the skill;
  // the PI_CHILD_AGENT guard is defense in depth.
  pi.on("resources_discover", () => {
    if (process.env.PI_CHILD_AGENT === "1") return undefined;
    return { skillPaths: [join(dirname(fileURLToPath(import.meta.url)), "skill", "pi-workflow-bg", "SKILL.md")] };
  });

  pi.on("session_start", (_e, ctx) => {
    uiCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    // Children never run workflows: they load no pi-workflow-bg extension (allowlist.ts) and the
    // workflow_bg tool refuses PI_CHILD_AGENT=1; this filter is defense in depth. Other modes
    // (TUI, RPC, JSON, print) keep the tools, so wait:true works in headless sessions too.
    if (process.env.PI_CHILD_AGENT === "1") pi.setActiveTools(pi.getActiveTools().filter((t) => !t.startsWith("workflow_bg")));
    hub.sink = sink;
    for (const m of hub.outbox.splice(0)) sink.deliver(m); // produced during a reload or session switch
    panel();
  });

  pi.on("session_shutdown", (e) => {
    if (hub.sink === sink) hub.sink = undefined;
    if (widgetOn) { widgetOn = false; uiCtx?.ui.setWidget("pi-workflow-bg", undefined); }
    // Only quitting ends the process; reload and session switches keep runs going for the next runtime.
    if (e.reason === "quit") for (const r of hub.runs.values()) if (r.state === "running") r.abort.abort();
  });

  // Role catalog: the main agent sees every role's name + description (never bodies) in its prompt.
  // Plus the workflow template catalog (names + descriptions + args, never bodies).
  // Prefer mutating systemPromptOptions.sections so Pi diffs sections incrementally and preserves
  // prompt caching; fall back to appending systemPrompt on hosts without systemPromptOptions.
  // Children never load this extension and must not see delegation guidance; guard for defense in depth.
  pi.on("before_agent_start", async (event: any, _ctx: any) => {
    if (process.env.PI_CHILD_AGENT === "1") return;
    const { roles, errors: roleErrors } = loadRoles(agentDir());
    const { templates, errors: templateErrors } = await loadTemplates(agentDir());
    const rolesSection = buildRolesCatalog(roles, roleErrors);
    const templatesSection = buildTemplatesCatalog(templates, templateErrors);
    if (event?.systemPromptOptions && typeof event.systemPromptOptions === "object") {
      const sections = (event.systemPromptOptions.sections ??= {});
      if (rolesSection) sections.workflow_roles = rolesSection.trim();
      else delete sections.workflow_roles;
      if (templatesSection) sections.workflow_templates = templatesSection.trim();
      else delete sections.workflow_templates;
      return;
    }
    if (!rolesSection && !templatesSection) return;
    return { systemPrompt: event.systemPrompt + (rolesSection ?? "") + (templatesSection ?? "") };
  });

  // Default model for workflow_bg agents that pin none: PI_WORKFLOW_BG_MODEL, else the current session model. Tool-level params and per-agent
  // opts still override (pi lets tool_call handlers edit input in place).
  pi.on("tool_call", (event: any, ctx: any) => {
    if (event.toolName !== "workflow_bg") return;
    if (event.input.model == null) {
      try { event.input.model = resolveDefaultModel(sessionModelOf(ctx)); } catch (err) { return { block: true, reason: err instanceof Error ? err.message : String(err) }; }
    }
    event.input.effort ??= DEFAULT_EFFORT;
  });

  pi.registerTool({
    name: "workflow_bg",
    label: "Workflow (background)",
    description:
      "The only way to delegate to other agents. Pass exactly one of " +
      "agent ({ prompt, role?, ... } for one agent), template (a name from the Workflow templates catalog), " +
      "or script/script_file (an ad-hoc script). Script format:\n" +
      SCRIPT_FORMAT + "\nBackground by default: returns a run id at once; the result arrives as a follow-up. " +
      "With wait:true it waits at most checkin_seconds (default 120s). " +
      `Up to ${DEFAULT_MAX_CONCURRENT_RUNS} runs at once by default (PI_WORKFLOW_BG_MAX_RUNS changes the limit); runs survive /reload. ` +
      "How to use it well (shapes, briefs, worktrees, deadlines, recipes): read the pi-workflow-bg skill.",
    promptSnippet: "workflow_bg: delegate to other agents (background follow-up, or wait:true for the result now)",
    promptGuidelines: [
      "Before delegating with workflow_bg, read the pi-workflow-bg skill (/skill:pi-workflow-bg).",
      "With workflow_bg, give each writing run its own git worktree cwd (one writing agent per worktree).",
      "Don't poll workflow_bg runs: results and check-in notices arrive by themselves; end your turn, and if a check-in shows no progress you can explain, cancel with workflow_bg_cancel and relaunch with a tighter brief.",
      "For workflow_bg templates that support flavors, omit flavor for the default; never pick high-stakes unless the user asks (the human is prompted to approve).",
      "For workflow_bg templates that support flavors, suggest flavor budget only when a budget note appears or the work is easy; let the user decide.",
    ],
    parameters: Type.Object({
      script: Type.Optional(Type.String({ description: "Workflow script source (starts with export const meta = {...})" })),
      script_file: Type.Optional(Type.String({ description: "Path to a file containing the workflow script" })),
      template: Type.Optional(Type.String({ description: "Template name from the Workflow templates catalog; runs with args as its arguments" })),
      agent: Type.Optional(Type.Object({
        prompt: Type.String({ description: "Task prompt for the single agent" }),
        role: Type.Optional(Type.String({ description: "Role name from the Workflow roles catalog" })),
        model: Type.Optional(Type.String({ description: "Provider-qualified model for this agent" })),
        effort: Type.Optional(Type.String({ description: "Thinking level for this agent" })),
        sessionKey: Type.Optional(Type.String({ description: "Optional session key for follow-ups (same key continues the conversation)" })),
        label: Type.Optional(Type.String({ description: "Optional display label (default: the role, else 'agent')" })),
        timeoutSeconds: Type.Optional(Type.Number({ description: "Per-agent wall-clock limit in seconds (forwarded as the agent timeout)" })),
      }, { description: "Single-agent call: runs one agent without a script (args ARE this object)" })),
      sessionKey: Type.Optional(Type.String({ description: "Not a top-level option: put sessionKey in agent { prompt, sessionKey } or in a script's agent() options" })),
      wait: Type.Optional(Type.Boolean({
        description:
          "Wait for the result in the same call, at most checkin_seconds (default 120s). If still running, returns a " +
          "'Still running...' message and the run continues in the background with check-ins every checkin_seconds. " +
          "Only with notify \"run\" (the default); Esc cancels only while still blocking.",
      })),
      args: Type.Optional(Type.Any()),
      concurrency: Type.Optional(Type.Number({ minimum: 1, maximum: 16 })),
      model: Type.Optional(Type.String({ description: "Default provider-qualified model for agents that do not pin one (default: PI_WORKFLOW_BG_MODEL, else the current session model; fails if neither is known)" })),
      effort: Type.Optional(Type.String({ description: "Default thinking level for agents that do not set one (default medium)" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Optional per-agent wall-clock limit for this run (default: none; agents run until done or cancelled)" })),
      checkin_seconds: Type.Optional(Type.Number({
        description:
          "Check-in interval (integer, 30..3000 s): every N seconds while the run continues, you get a follow-up with each agent's progress " +
          "and a cancel-or-change choice, so you can judge whether it is stuck. The run is NOT killed; the same interval " +
          "repeats until the run finishes or fails (the longest gap between check-ins is 50 minutes), " +
          "and the result always arrives. Pick roughly how long you expect it to take. " +
          "Required for background runs; with wait:true it is the max wait (default 120s), then the run continues in the background with the same interval.",
      })),
      notify: Type.Optional(Type.Union([Type.Literal("run"), Type.Literal("agent"), Type.Array(Type.String(), { minItems: 1 })], {
        description:
          'When to wake you. "run" (default): once, when the whole workflow finishes. "agent": also as each sub-agent finishes, with its ' +
          "output, so you can act on partial results while the rest keep running; the final run result still arrives at the end. " +
          "A list of agent labels (with `*` wildcards) notifies only those agents; the rest wait for the final result. " +
          "Ignored for the agent shape (one agent: its result is the only message).",
      })),
      cwd: Type.Optional(Type.String({ description: "Working directory shared by all of this run's agents (default: the session cwd). One writing agent per worktree: give each writing run its own." })),
      on_agent_failure: Type.Optional(Type.Union([Type.Literal("stop"), Type.Literal("continue")], {
        description:
          'On an agent error or timeout: "stop" (default) stops the run at once and reports the failure plus completed outputs; ' +
          '"continue" lets the run continue with null for the failed agent and sends a pi-workflow-bg-agent-failed follow-up.',
      })),
    }),
    async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: unknown, ctx: any) {
      if (process.env.PI_CHILD_AGENT === "1") throw new Error("workflow_bg is not available inside a workflow child (PI_CHILD_AGENT=1)");
      // Exactly one call shape per call: script/script_file, template, or agent.
      const hasScript = typeof params.script === "string" && params.script.trim() !== "";
      const hasScriptFile = typeof params.script_file === "string" && params.script_file.trim() !== "";
      const hasTemplate = typeof params.template === "string" && params.template.trim() !== "";
      const hasAgent = params.agent !== undefined && params.agent !== null;
      const sources = [hasScript, hasScriptFile, hasTemplate, hasAgent].filter(Boolean).length;
      if (sources !== 1) throw new Error("workflow_bg: pass exactly one of script/script_file, template, agent");
      // sessionKey is per agent: in the agent shape or a script's agent() options. A top-level
      // one would otherwise be silently ignored, so the follow-up would quietly not continue.
      if (params.sessionKey !== undefined) {
        throw new Error("workflow_bg: sessionKey is not a top-level option; put it in agent: { prompt, sessionKey } or in a script's agent() options");
      }
      const wait = params.wait ?? false;
      // A single agent's per-agent notice IS its result, so the agent shape always delivers once ("run").
      const notify = hasAgent ? "run" : normalizeNotify(params.notify);
      const onAgentFailure = params.on_agent_failure ?? "stop";
      if (onAgentFailure !== "stop" && onAgentFailure !== "continue") {
        throw new Error('workflow_bg: on_agent_failure must be "stop" or "continue"');
      }
      if (wait && notify !== "run") throw new Error('workflow_bg: wait: true only supports notify "run" (the default)');
      if (!wait && params.checkin_seconds === undefined) {
        throw new Error("workflow_bg: checkin_seconds (the check-in interval in seconds, 30..3000) is required for background runs; omit it only with wait: true");
      }
      // Periodic + mandatory: the interval is validated here (not in the schema) so every
      // rejection names both bounds; the run is NOT started when it fails.
      if (params.checkin_seconds !== undefined) {
        const checkinErr = checkinSecondsError(params.checkin_seconds);
        if (checkinErr) throw new Error(`workflow_bg: ${checkinErr}`);
      }
      // Models often serialize objects: accept a JSON string wherever an object belongs
      // (mirrors normalizeNotify's leniency for notify lists). A non-JSON string stays a string.
      const coerceArgs = (v: unknown): unknown => {
        if (typeof v !== "string") return v;
        const s = v.trim();
        if (!s.startsWith("{") && !s.startsWith("[")) return v;
        try { return JSON.parse(s); } catch { return v; }
      };
      let script: string;
      let runArgs: unknown;
      if (hasAgent) {
        const agent = coerceArgs(params.agent) as Record<string, unknown>;
        if (typeof agent !== "object" || Array.isArray(agent) || agent === null) {
          throw new Error("workflow_bg: agent needs a prompt string");
        }
        const allowed = ["prompt", "role", "label", "model", "effort", "sessionKey", "timeoutSeconds"];
        const unknown = Object.keys(agent).filter((k) => !allowed.includes(k));
        if (unknown.length > 0) {
          throw new Error(`workflow_bg: unknown agent option(s) ${unknown.sort().join(", ")}; allowed: prompt, role, label, model, effort, sessionKey, timeoutSeconds`);
        }
        if (typeof agent.prompt !== "string" || agent.prompt.trim() === "") {
          throw new Error("workflow_bg: agent needs a prompt string");
        }
        // Validate at call time (like scripts): an immediate error, never a run that fails a moment later.
        if (agent.sessionKey !== undefined && (typeof agent.sessionKey !== "string" || !SESSION_KEY_RE.test(agent.sessionKey))) {
          throw new Error(`invalid sessionKey "${String(agent.sessionKey)}" (allowed: A-Z a-z 0-9 . _ -, at most 64)`);
        }
        if (agent.role !== undefined) {
          const { roles } = loadRoles(agentDir());
          if (typeof agent.role !== "string" || !roles.has(agent.role)) {
            throw new Error(`unknown role "${String(agent.role)}"; available roles: ${[...roles.keys()].sort().join(", ") || "(none)"}`);
          }
        }
        // The single-agent call runs the built-in template with args = the agent object: one execution path.
        script = readFileSync(fileURLToPath(new URL("./builtin-agent.js", import.meta.url)), "utf8");
        runArgs = agent;
      } else if (hasTemplate) {
        const { templates } = await loadTemplates(agentDir());
        const template = resolveTemplate(templates, params.template);
        runArgs = coerceArgs(params.args);
        validateTemplateArgs(template, runArgs);
        script = template.script;
      } else {
        script = params.script ?? (params.script_file ? readFileSync(params.script_file, "utf8") : "");
        if (!script.trim()) throw new Error("workflow_bg needs `script` or `script_file`");
        runArgs = coerceArgs(params.args);
      }
      // Flavors: resolve args.flavor/args.models once here (single logic source: flavors.mjs);
      // the resolved map travels to the preamble via the startRun spec, never a second resolver.
      // The gate below covers all three shapes (template, script, agent) in both modes: runArgs
      // is shape-agnostic here, and this runs before spawning, independent of wait.
      const flavorArgs = runArgs !== null && typeof runArgs === "object" && !Array.isArray(runArgs)
        ? (runArgs as Record<string, unknown>) : {};
      const wantsFlavor = flavorArgs.flavor !== undefined || flavorArgs.models !== undefined;
      let flavorCtx: FlavorContext;
      let needsApproval = false;
      try {
        const table = loadFlavors(join(agentDir(), "workflows", "flavors.json"));
        const resolved = resolveSteps(table, {
          flavor: flavorArgs.flavor as string | undefined,
          models: flavorArgs.models as Record<string, unknown> | undefined,
        });
        flavorCtx = { flavor: resolved.flavor, models: resolved.steps };
        needsApproval = resolved.needsApproval;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A launch that asks for flavors fails fast on a missing/invalid table; other launches
        // run, and pick throws this message if a script calls it.
        if (wantsFlavor) throw new Error(`workflow_bg: ${message}`);
        flavorCtx = { error: message };
      }
      // Approval gate: ctx.ui.confirm is reachable from a tool's execute (it receives the full
      // ExtensionContext). Without dialog UI (child, headless) or on decline the tool returns an
      // error and the run is NOT started. Children are refused by construction too
      // (PI_CHILD_AGENT above, plus the child guard in session_start).
      const gate = approvalDecision(needsApproval, {
        hasUI: ctx?.hasUI !== false,
        canConfirm: typeof ctx?.ui?.confirm === "function",
      });
      if (gate.action === "ask") {
        const ok = await ctx.ui.confirm(
          "Approve this workflow run?",
          `This run needs human approval (flavor "${flavorCtx.flavor}" or a top-tier model override). Start it?`,
        );
        if (!ok) throw new Error(APPROVAL_REFUSAL);
      } else if (gate.action === "refuse") {
        throw new Error(gate.error);
      }
      const waitIntervalMs = (params.checkin_seconds ?? 120) * 1000;
      const agentSessionKey = hasAgent && typeof (runArgs as Record<string, unknown>)?.sessionKey === "string"
        ? (runArgs as Record<string, unknown>).sessionKey as string
        : undefined;
      const { run, sharing, skipped } = await startRun({
        script,
        flavor: flavorCtx,
        cwd: params.cwd ?? ctx?.cwd ?? process.cwd(),
        origin: { id: sessionId, label: ctx?.sessionManager?.getSessionName?.() ?? sessionId.slice(0, 8) },
        checkinMs: wait ? waitIntervalMs : (params.checkin_seconds ?? 0) * 1000,
        notify,
        wait,
        onAgentFailure,
        args: runArgs, concurrency: params.concurrency, model: params.model, effort: params.effort, timeoutSeconds: params.timeoutSeconds, sessionModel: sessionModelOf(ctx),
        ...(agentSessionKey ? { agentSessionKey } : {}),
      });
      const withHint = (text: string) => text;
      if (wait) {
        // Bounded blocking mode: wait at most checkin_seconds (default 120s). Esc cancels only while blocking.
        const onAbort = () => run.abort.abort();
        if (_signal.aborted) onAbort();
        else _signal.addEventListener("abort", onAbort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const detach = new Promise<{ detached: true }>((resolve) => {
            timer = setTimeout(() => resolve({ detached: true }), waitIntervalMs);
          });
          const done = (run.completion as Promise<string>).then(
            (text) => ({ detached: false as const, ok: true as const, text }),
            (err) => ({ detached: false as const, ok: false as const, err }),
          );
          const raced = await Promise.race([done, detach]);
          if (!raced.detached) {
            if (raced.ok) return { content: [{ type: "text", text: withHint(raced.text) }], details: { runId: run.id, file: run.file } };
            throw raced.err instanceof Error ? raced.err : new Error(String(raced.err));
          }
          if (run.endedAt !== undefined || run.state !== "running") {
            try {
              const text = await run.completion;
              return { content: [{ type: "text", text: withHint(text) }], details: { runId: run.id, file: run.file } };
            } catch (err) {
              throw err instanceof Error ? err : new Error(String(err));
            }
          }
          run.wait = false;
          armCheckin(run);
          _signal.removeEventListener("abort", onAbort);
          const t = ago(waitIntervalMs);
          const text = `Still running after ${t}: ${describe(run)}\nIt continues in the background: the result arrives as a follow-up message, with a check-in every ${t} while it is still running.`;
          return { content: [{ type: "text", text: withHint(text) }], details: { runId: run.id, file: run.file } };
        } finally {
          if (timer) clearTimeout(timer);
          _signal.removeEventListener("abort", onAbort);
        }
      }
      return {
        content: [{
          type: "text",
          text: withHint(
            `Started background workflow ${run.name} [${run.id}] in ${run.cwd}. The result will arrive as a follow-up message; full output will be saved to ${run.file}.` +
            (Array.isArray(run.notify) ? `\nPer-agent notices only for: ${run.notify.join(", ")}.` : "") +
            (skipped.length ? `\nNote: children.json entries not found (skipped for this run's agents): ${skipped.join("; ")}` : "") +
            (sharing.length
              ? `\nWARNING: ${sharing.map((r) => `${r.name} [${r.id}]`).join(", ")} already runs in this same directory. If either run writes files they can interfere; ` +
                "unless both are read-only, cancel this run and restart it in its own worktree via `cwd`."
              : "")),
        }],
        details: { runId: run.id, file: run.file },
      };
    },
  });

  pi.registerTool({
    name: "workflow_bg_checkin",
    label: "Workflow (background) check-in interval",
    description: "Change the check-in interval for a running background workflow (integer seconds from now, 30..3000; the new interval repeats for every later check-in, longest gap 50 minutes).",
    parameters: Type.Object({ runId: Type.String(), seconds: Type.Number() }),
    async execute(_id: string, params: any) {
      // Periodic + mandatory: only the interval can change (30..3000, both bounds named on error).
      const checkinErr = checkinSecondsError(params.seconds);
      if (checkinErr) throw new Error(`workflow_bg_checkin: ${checkinErr}`);
      const r = hub.runs.get(params.runId);
      if (!r || r.state !== "running") {
        return {
          content: [{ type: "text", text: `No running workflow ${params.runId}` }],
          details: { runId: params.runId, updated: false },
        };
      }
      r.checkinMs = params.seconds * 1000;
      armCheckin(r);
      return {
        content: [{ type: "text", text: `Check-in interval for ${r.name} [${r.id}] changed to every ${ago(r.checkinMs)} (periodic: the next check-in comes in ${ago(r.checkinMs)}; longest gap 50 minutes).` }],
        details: { runId: r.id, updated: true, checkinMs: r.checkinMs },
      };
    },
  });

  pi.registerTool({
    name: "workflow_bg_status",
    label: "Workflow (background) status",
    description: "Show background workflow runs: state, phase, per-agent status, recent logs. Omit runId to list all.",
    parameters: Type.Object({ runId: Type.Optional(Type.String()) }),
    async execute(_id: string, params: any) {
      const list = params.runId ? ([hub.runs.get(params.runId)].filter(Boolean) as Run[]) : [...hub.runs.values()];
      if (list.length === 0) {
        return {
          content: [{ type: "text", text: params.runId ? `No run ${params.runId}` : "No background workflows." }],
          details: { runIds: [] as string[] },
        };
      }
      return {
        content: [{ type: "text", text: list.map((r) => fromElsewhere(r.origin.id, r.origin.label) + describe(r)).join("\n\n") }],
        details: { runIds: list.map((r) => r.id) },
      };
    },
  });

  pi.registerTool({
    name: "workflow_bg_cancel",
    label: "Workflow (background) cancel",
    description: "Cancel a running background workflow (kills its child agents).",
    parameters: Type.Object({ runId: Type.String() }),
    async execute(_id: string, params: any) {
      const r = hub.runs.get(params.runId);
      if (!r || r.state !== "running") {
        return {
          content: [{ type: "text", text: `No running workflow ${params.runId}` }],
          details: { runId: params.runId, cancelled: false },
        };
      }
      r.abort.abort();
      return {
        content: [{ type: "text", text: `Cancelling ${r.name} [${r.id}]` }],
        details: { runId: r.id, cancelled: true },
      };
    },
  });
}
