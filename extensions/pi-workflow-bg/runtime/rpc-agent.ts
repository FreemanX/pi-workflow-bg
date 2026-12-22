import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Static, TSchema } from "typebox";
import {
  type AgentProgressEvent,
  type AgentRunOptions,
  formatDuration,
  HEADLESS_UNSAFE_TOOLS,
} from "./agent.ts";
import {
  STRUCTURED_OUTPUT_DESCRIPTION,
  STRUCTURED_OUTPUT_LABEL,
  STRUCTURED_OUTPUT_PROMPT_SNIPPET,
  STRUCTURED_OUTPUT_TOOL_NAME,
  structuredOutputContract,
  structuredOutputGuidelines,
} from "./structured-output.ts";
import { MAX_CONCURRENT_AGENTS } from "./workflow.ts";

/**
 * Out-of-process subagent runner.
 *
 * This runner instead does what the sibling `subagent` extension does: one child `pi --mode rpc`
 * process per agent. Nothing is shared, so width is bounded only by provider rate limits. Measured
 * Measured:
 *
 *    2 concurrent children ..... 2/2 ok, 5.4s wall
 *    8 concurrent children ..... 8/8 ok, 5.4s wall
 *   16 concurrent children .... 16/16 ok, 6.7s wall
 *
 * i.e. flat wall-clock from 2 to 16, i.e. real parallelism rather than contention.
 *
 * Protocol: newline-delimited JSON on the child's stdin/stdout. We send
 * `{id, type:"prompt", message}`, treat the `agent_settled` event as the completion marker (NOT
 * `agent_end`, which can be followed by a retry or compaction), then ask for the final text with
 * `get_last_assistant_text` rather than reducing the whole transcript ourselves.
 */

/** How long to wait for the child to exit on its own before escalating to signals. */
const TEARDOWN_GRACE_MS = 1_000;
/** How long each signal gets before escalating. */
const KILL_GRACE_MS = 1_000;

/**
 * Env marker recording how deep in a workflow-of-workflows this process sits.
 *
 * Children are full `pi` processes that load the host's extensions, so a subagent can call
 * `workflow` again -- the tool guidance advertises exactly that. Unbounded, two levels at full
 * width is 16 x 16 = 256 concurrent `pi` processes, each a complete runtime. The marker is inherited: each child increments its parent's depth.
 */
const AGENT_DEPTH_ENV = "PI_WORKFLOW_AGENT_DEPTH";

/**
 * Width allowed at each nesting depth. Index 0 is a top-level workflow.
 *
 * Bounds the whole process tree at 16 x 4 x 1 = 64 rather than 256-and-rising, while leaving a
 * top-level fan-out completely unrestricted. Depths past the end of the ladder reuse its last entry.
 */
const DEPTH_CONCURRENCY_LADDER = [MAX_CONCURRENT_AGENTS, 4, 1] as const;

/** Nesting depth of THIS process: 0 when a human started it, N when a workflow agent N levels up did. */
function currentAgentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env[AGENT_DEPTH_ENV] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Highest width this runner is willing to be driven at, given how deeply nested it already is. */
export function rpcMaxSafeConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const depth = currentAgentDepth(env);
  return DEPTH_CONCURRENCY_LADDER[Math.min(depth, DEPTH_CONCURRENCY_LADDER.length - 1)];
}

/**
 * Highest width this runner is willing to be driven at from a top-level session.
 *
 * Deliberately the module-wide ceiling rather than an independent number: this runner shares
 * nothing between agents, so it has no limit of its own below the global cap, and spelling a second
 * `16` here would silently clamp everything back down the day {@link MAX_CONCURRENT_AGENTS} moves.
 */
export const RPC_MAX_SAFE_CONCURRENCY = MAX_CONCURRENT_AGENTS;

export interface RpcWorkflowAgentOptions {
  cwd?: string;
  /** Path to the pi binary. Defaults to $PI_BIN, then plain `pi` resolved via PATH. */
  piBinary?: string;
  /** Extra system guidance prepended to every subagent task. */
  instructions?: string;
  /**
   * Model for subagents that do not pin one, e.g. the host session's current model.
   *
   * Unlike a per-run `options.model` this does NOT count as pinning, so an unpinned subagent still
   * inherits {@link inheritedThinkingLevel} -- matching the in-process runner, where the host model
   * arrived as a session option and `resolveModelSelection` still returned the inherited level.
   * Without this a child resolves its own default from settings, so subagents silently diverge from
   * the host session's model the moment the user picks one with `--model` or `/model`.
   */
  defaultModel?: string;
  /**
   * Parent session thinking level, applied to subagents that do not request one.
   */
  inheritedThinkingLevel?: string;
  /** Tool names withheld from subagents. Defaults to {@link HEADLESS_UNSAFE_TOOLS}. */
  excludeTools?: string[];
  /** Default wall-clock limit per subagent run, in milliseconds. */
  timeoutMs?: number;
  /** Environment for spawned children. Defaults to this process's. */
  env?: NodeJS.ProcessEnv;
}

interface ChildMessage {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: { text?: string | null };
  message?: { stopReason?: string; errorMessage?: string };
  toolName?: string;
  isError?: boolean;
  attempt?: number;
  maxAttempts?: number;
}

/**
 * Split a byte stream into JSONL records.
 *
 * Deliberately splits on `\n` only, and strips a single trailing `\r`. `readline` would also break
 * on U+2028/U+2029, which appear inside legitimate JSON string payloads and would corrupt records.
 */
export class JsonlDecoder {
  private buffer = "";

  push(chunk: string): unknown[] {
    this.buffer += chunk;
    const out: unknown[] = [];
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A malformed record is a child-side bug, not a reason to tear down a working stream.
      }
    }
    return out;
  }
}

/** Detached children get their own process group, so one signal reaches every tool subprocess. */
const DETACH_CHILDREN = process.platform !== "win32";

export class RpcWorkflowAgent {
  /** Consumed by `runWorkflow` to clamp the limiter to what this runner can survive. */
  readonly maxSafeConcurrency: number;

  private readonly cwd: string;
  private readonly piBinary: string;
  private readonly instructions?: string;
  private readonly defaultModel?: string;
  private readonly inheritedThinkingLevel?: string;
  private readonly excludeTools: string[];
  private readonly timeoutMs: number;
  private readonly childEnv: NodeJS.ProcessEnv;

  constructor(options: RpcWorkflowAgentOptions = {}) {
    const env = options.env ?? process.env;
    this.cwd = options.cwd ?? process.cwd();
    this.piBinary = options.piBinary ?? env.PI_BIN ?? "pi";
    this.instructions = options.instructions;
    this.defaultModel = options.defaultModel;
    this.inheritedThinkingLevel = options.inheritedThinkingLevel;
    this.excludeTools = options.excludeTools ?? [...HEADLESS_UNSAFE_TOOLS];
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.maxSafeConcurrency = rpcMaxSafeConcurrency(env);
    // Children are one level deeper than this process, and read that back through the same marker.
    this.childEnv = { ...env, [AGENT_DEPTH_ENV]: String(currentAgentDepth(env) + 1) };
  }

  async run<TSchemaDef extends TSchema | undefined = undefined>(
    prompt: string,
    options: AgentRunOptions<TSchemaDef> = {},
  ): Promise<TSchemaDef extends TSchema ? Static<TSchemaDef> : string> {
    const opts = options as AgentRunOptions<any>;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    if (opts.signal?.aborted) throw new Error("Subagent was aborted");

    const workspace = mkdtempSync(join(tmpdir(), "pi-workflow-agent-"));
    const structuredPath = join(workspace, "structured-output.json");

    try {
      const args = this.buildArgs(opts, workspace, structuredPath);
      // With a schema the result arrives through the child's `structured_output` tool, which
      // terminates the turn -- so there is deliberately no final assistant text to ask for, and
      // demanding one would fail every structured run.
      const text = await this.driveChild(args, this.buildPrompt(prompt, opts), opts, timeoutMs, !opts.schema);

      if (!opts.schema) return text as never;

      // The child's tool wrote pi-validated params here. Absence means the agent stopped without
      // honouring the output contract, which is the same failure the in-process runner reports.
      let raw: string;
      try {
        raw = readFileSync(structuredPath, "utf8");
      } catch {
        throw new Error(`Subagent finished without calling ${STRUCTURED_OUTPUT_TOOL_NAME}`);
      }
      try {
        return JSON.parse(raw) as never;
      } catch (error) {
        throw new Error(
          `Subagent wrote unparseable ${STRUCTURED_OUTPUT_TOOL_NAME}: ${(error as Error).message}`,
        );
      }
    } finally {
      try {
        rmSync(workspace, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of a temp dir; never mask the run's own outcome.
      }
    }
  }

  // Protected so ChildRunner overrides it.
  protected buildArgs(options: AgentRunOptions<any>, workspace: string, structuredPath: string): string[] {
    const args = ["--mode", "rpc", "--no-session"];
    // Only an explicit per-run pin counts as pinning: `defaultModel` carries the host session's
    // model, which the parent turn's thinking level is still meant to apply to.
    const model = options.model ?? this.defaultModel;
    if (model) args.push("--model", model);
    const thinking = options.thinkingLevel ?? (options.model ? undefined : this.inheritedThinkingLevel);
    if (thinking) args.push("--thinking", thinking);
    if (this.excludeTools.length > 0) args.push("--exclude-tools", this.excludeTools.join(","));
    if (options.schema) {
      // A parent-process closure cannot be called by an out-of-process child: pi's RPC surface has
      // no tool-call bridging (the only parent-served channel is extension UI). So register the
      // same tool INSIDE the child, keeping pi's own schema validation and the terminating
      // single-call contract, and hand the validated params back through a file.
      args.push("--extension", this.writeStructuredOutputExtension(workspace, options.schema, structuredPath));
    }
    return args;
  }

  /**
   * Generate a single-purpose child extension that registers `structured_output` for this run.
   *
   * The tool's identity (name, description, guidelines) is interpolated from the shared constants in
   * `structured-output.ts` rather than restated, so the out-of-process contract cannot drift from
   * the in-process one. The body stays self-contained on purpose: this file is written to a temp dir
   * and a relative import back into the package would not resolve from there.
   */
  private writeStructuredOutputExtension(workspace: string, schema: unknown, outPath: string): string {
    const path = join(workspace, "structured-output-extension.ts");
    const source = `import { defineTool } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";

const SCHEMA = ${JSON.stringify(schema)};
const OUT_PATH = ${JSON.stringify(outPath)};
const TOOL_NAME = ${JSON.stringify(STRUCTURED_OUTPUT_TOOL_NAME)};

export default function extension(pi: any) {
  const tool = defineTool({
    name: TOOL_NAME,
    label: ${JSON.stringify(STRUCTURED_OUTPUT_LABEL)},
    description: ${JSON.stringify(STRUCTURED_OUTPUT_DESCRIPTION)},
    promptSnippet: ${JSON.stringify(STRUCTURED_OUTPUT_PROMPT_SNIPPET)},
    promptGuidelines: ${JSON.stringify(structuredOutputGuidelines())},
    parameters: SCHEMA as any,
    async execute(_toolCallId: unknown, params: unknown) {
      writeFileSync(OUT_PATH, JSON.stringify(params), { mode: 0o600 });
      return {
        content: [{ type: "text", text: "Structured output received." }],
        details: params,
        terminate: true,
      };
    },
  });
  pi.registerTool(tool);
  pi.on("session_start", () => {
    const active = pi.getActiveTools();
    if (!active.includes(TOOL_NAME)) pi.setActiveTools([...active, TOOL_NAME]);
  });
}
`;
    writeFileSync(path, source, { mode: 0o600 });
    return path;
  }

  private buildPrompt(prompt: string, options: AgentRunOptions<any>): string {
    const parts = [
      this.instructions,
      options.instructions,
      options.label ? `Task label: ${options.label}` : undefined,
      prompt,
    ].filter(Boolean) as string[];

    if (options.schema) parts.push(structuredOutputContract());

    return parts.join("\n\n");
  }

  /**
   * Spawn one child, submit the task, and resolve its final assistant text.
   *
   * Every exit path tears the child down, including abort and timeout: `prompt` never settling must
   * not leak a process, and the child owns tool subprocesses of its own.
   */
  private driveChild(
    args: string[],
    message: string,
    options: AgentRunOptions<any>,
    timeoutMs: number,
    expectText: boolean,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(this.piBinary, args, {
        cwd: this.cwd,
        env: this.childEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group, so teardown reaches the child's own tool subprocesses (bash, ...)
        // in one signal instead of leaving them holding a lock. Matches the sibling `subagent`
        // runner; a pid-scan tree walk would race pid reuse.
        detached: DETACH_CHILDREN,
      });
      const decoder = new JsonlDecoder();
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const teardownTimers: Array<ReturnType<typeof setTimeout>> = [];
      // Ids we actually issued. A response correlating to none of them is unsolicited and must not
      // be allowed to settle the run -- the sibling `subagent` runner rejects those outright.
      const sentIds = new Set<string>();
      let textRequestId: string | undefined;
      let stderr = "";
      let sequence = 0;
      let turnCount = 0;
      let settled = false;
      let finished = false;
      let exited = false;
      let stopReason: string | undefined;
      let stopErrorMessage: string | undefined;
      let removeAbortListener: (() => void) | undefined;

      const schedule = (fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        (timer as unknown as { unref?: () => void }).unref?.();
        timers.push(timer);
        return timer;
      };

      const signalGroup = (signal: NodeJS.Signals) => {
        if (exited || child.exitCode !== null || child.signalCode !== null) return;
        if (typeof child.pid !== "number") return;
        try {
          // Negative pid targets the whole group; only valid because we spawned detached.
          if (DETACH_CHILDREN) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          // Already gone, or the group leader was reaped.
        }
      };

      const teardown = () => {
        try {
          child.stdin.end();
        } catch {
          // Already closed.
        }
        // Nothing left to signal, and an escalation timer armed here would outlive the child it was
        // meant to kill -- holding the event loop open for the full grace window on every run that
        // ends because the child exited first.
        if (exited) return;
        // Deliberately NOT unref'd: a wedged child must still be signalled even if this is the last
        // work in the loop. `close` disarms these, so a child that exits on EOF costs nothing.
        teardownTimers.push(
          setTimeout(() => {
            signalGroup("SIGTERM");
            teardownTimers.push(setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS));
          }, TEARDOWN_GRACE_MS),
        );
      };

      const done = (error: Error | null, value?: string) => {
        if (finished) return;
        finished = true;
        for (const timer of timers) clearTimeout(timer);
        removeAbortListener?.();
        teardown();
        if (error) reject(error);
        else resolve(value ?? "");
      };

      const send = (type: string, fields: Record<string, unknown> = {}): string => {
        const id = `wf:${++sequence}`;
        sentIds.add(id);
        try {
          child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
        } catch (error) {
          done(new Error(`Failed to write to subagent: ${(error as Error).message}`));
        }
        return id;
      };

      /** True when a response belongs to a command we sent. Tolerates a host that omits the id. */
      const correlates = (msg: ChildMessage, expectedId?: string): boolean => {
        if (msg.id === undefined) return true;
        return expectedId === undefined ? sentIds.has(msg.id) : msg.id === expectedId;
      };

      /**
       * Refuse a run whose last assistant message ended badly.
       *
       * A terminal provider error still emits `agent_settled`, and `get_last_assistant_text` would
       * then hand back either "" or prose from an earlier turn -- reporting a failed agent as a
       * successful one, with the caller unable to tell a truncated answer from a complete one. For
       * pi's built-in retry, retried errors are overwritten by the retry's own `message_end`, so
       * only a terminal failure reaches here.
       */
      const failureFromStopReason = (): Error | undefined => {
        if (stopReason === "error") return new Error(stopErrorMessage || "Subagent provider request failed");
        if (stopReason === "aborted") return new Error("Subagent was aborted");
        return undefined;
      };

      if (options.signal) {
        const onAbort = () => done(new Error("Subagent was aborted"));
        options.signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
      }
      schedule(() => done(new Error(`Subagent timed out after ${formatDuration(timeoutMs)}`)), timeoutMs);

      // An async EPIPE on a stdin whose child is already gone has no listener otherwise, and the
      // try/catch around `end()` cannot catch an event.
      child.stdin.on("error", () => {});

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        for (const record of decoder.push(chunk)) {
          const msg = record as ChildMessage;

          if (msg.type === "response" && msg.command === "get_last_assistant_text") {
            if (!correlates(msg, textRequestId)) continue;
            const text = msg.success ? msg.data?.text : undefined;
            if (typeof text === "string") done(null, text.trim());
            else done(new Error(msg.error || "Subagent produced no assistant response"));
            continue;
          }
          // get_session_stats is best-effort context telemetry fired
          // by onTurnEnd below; a rejection (or an older child that lacks the command) must never
          // fail the run, so it falls through to progressFor, which ignores a failed stats response.
          if (msg.type === "response" && msg.success === false && correlates(msg) && msg.command !== "get_session_stats") {
            done(new Error(`Subagent rejected ${msg.command}: ${msg.error ?? "unknown error"}`));
            continue;
          }
          if (msg.type === "message_end" && msg.message) {
            // Last one wins: a retried error is superseded by the retry's own outcome.
            stopReason = msg.message.stopReason;
            stopErrorMessage = msg.message.errorMessage;
            continue;
          }
          if (msg.type === "turn_start") turnCount++;
          // after every turn_end, hand the child's send function to
          // the onTurnEnd hook (a no-op here; ChildRunner fires get_session_stats through it).
          // Fire-and-forget: a hook throw must never fail the run or break this stdout loop.
          if (msg.type === "turn_end") {
            try { this.onTurnEnd(send); } catch { /* stats hook failed: ignore */ }
          }
          // `agent_end` is not completion: a retry, compaction, or queued follow-up may still run.
          if (msg.type === "agent_settled" && !settled) {
            settled = true;
            const failure = failureFromStopReason();
            if (failure) done(failure);
            else if (expectText) textRequestId = send("get_last_assistant_text");
            else done(null, "");
            continue;
          }
          const progress = this.progressFor(msg, turnCount);
          if (progress) options.onProgress?.(progress);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        if (stderr.length > 4_000) stderr = stderr.slice(-4_000);
      });

      child.on("error", (error) => done(new Error(`Failed to spawn subagent: ${error.message}`)));
      child.on("close", (code, signal) => {
        exited = true;
        // The child and its stdio have settled; stop aiming signals at a group id the kernel may
        // now be free to reuse.
        for (const timer of teardownTimers) clearTimeout(timer);
        teardownTimers.length = 0;
        if (finished) return;
        const detail = [
          settled ? "child exited before returning its final text" : "child exited before settling",
          `code=${code}`,
          signal ? `signal=${signal}` : undefined,
          stderr.trim() ? `stderr: ${stderr.trim()}` : undefined,
        ]
          .filter(Boolean)
          .join(" ");
        done(new Error(`Subagent failed: ${detail}`));
      });

      send("prompt", { message: `Task: ${message}` });
    });
  }

  // optional hook receiving the child's send function at every
  // turn_end, so subclasses can fire follow-up commands (get_session_stats) over the same RPC
  // channel. A no-op here; driveChild already routes the command's response back through
  // progressFor, and already excludes its failures from the fatal response path above.
  protected onTurnEnd(_send: (type: string, fields?: Record<string, unknown>) => string): void {}

  // Protected so ChildRunner overrides it.
  protected progressFor(msg: ChildMessage, turnCount: number): AgentProgressEvent | undefined {
    switch (msg.type) {
      case "turn_start":
        return { activity: `turn ${turnCount}` };
      case "tool_execution_start":
        return msg.toolName ? { activity: `running ${msg.toolName}` } : undefined;
      case "tool_execution_end":
        return msg.toolName ? { activity: `${msg.isError ? "failed" : "finished"} ${msg.toolName}` } : undefined;
      case "auto_retry_start":
        return { activity: `retry ${msg.attempt ?? "?"}/${msg.maxAttempts ?? "?"}` };
      case "compaction_start":
        return { activity: "compacting context" };
      default:
        return undefined;
    }
  }
}
