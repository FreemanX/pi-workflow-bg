import vm from "node:vm";
import type { TSchema } from "typebox";
import {
  DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS,
  type WorkflowAgent, // type-only
  type WorkflowAgentOptions,
} from "./agent.ts";
import { parseWorkflowScript, type WorkflowMeta, type WorkflowMetaPhase } from "./meta-parser.ts";

export { parseWorkflowScript };
export type { WorkflowMeta, WorkflowMetaPhase };

/**
 * Mirrors pi's thinking levels (the union behind `pi.getThinkingLevel()`).
 * Spelled out here because the constant is not re-exported by `@earendil-works/pi-ai`.
 */
export const WORKFLOW_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_WORKFLOW_AGENT_TIMEOUT_SECONDS = DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS / 1000;

/**
 * Default and hard-ceiling number of agents executing at once.
 *
 * These bound simultaneous execution only. A workflow may still declare as many agents as it
 * likes; a wide `parallel()` drains through the limiter in batches.
 *
 * Width is limited by the RUNNER, not by this module, so the effective ceiling is the smaller of
 * {@link MAX_CONCURRENT_AGENTS} and the runner's own `maxSafeConcurrency`:
 *
 *   - `RpcWorkflowAgent` (out-of-process, one child `pi --mode rpc` per agent) shares nothing
 *     between children, so it advertises this whole ceiling and width is bounded by provider rate
 *     limits. Measured: 2 children 5.4s wall, 8 children 5.4s, 16 children 6.7s -- flat, i.e. real
 *     parallelism. It advertises less inside a nested workflow, so a workflow-of-workflows cannot
 *     multiply this ceiling by itself at every level.
 *
 * CPU count is meaningless for work that is almost entirely waiting on a model API, so
 * `hardwareConcurrency` is not used in this calculation.
 */
export const DEFAULT_CONCURRENT_AGENTS = 4;
export const MAX_CONCURRENT_AGENTS = 16;

export type WorkflowEffort = (typeof WORKFLOW_EFFORT_LEVELS)[number];

export interface WorkflowRunOptions extends WorkflowAgentOptions {
  args?: unknown;
  agent?: Pick<WorkflowAgent, "run">;
  concurrency?: number;
  tokenBudget?: number | null;
  signal?: AbortSignal;
  /** Model used by agents that do not pin one themselves, e.g. "anthropic/claude-opus-5". */
  defaultModel?: string;
  /** Thinking level used by agents that do not set `effort` themselves. */
  defaultEffort?: WorkflowEffort;
  /** Wall-clock limit applied to agents that do not set `timeoutSeconds` themselves. */
  defaultTimeoutSeconds?: number;
  onLog?: (message: string) => void;
  onPhase?: (title: string) => void;
  onAgentStart?: (event: {
    runId: number;
    label: string;
    phase?: string;
    prompt: string;
    model?: string;
    effort?: WorkflowEffort;
  }) => void;
  onAgentProgress?: (event: { runId: number; label: string; phase?: string; activity: string }) => void;
  onAgentEnd?: (event: { runId: number; label: string; phase?: string; result: unknown; error?: string }) => void;
}

export interface WorkflowRunResult<T = unknown> {
  meta: WorkflowMeta;
  result: T;
  logs: string[];
  phases: string[];
  agentCount: number;
  durationMs: number;
}

export interface AgentOptions<TSchemaDef extends TSchema | undefined = TSchema | undefined> {
  label?: string;
  phase?: string;
  schema?: TSchemaDef;
  /** Provider-qualified model for this agent, e.g. "anthropic/claude-opus-5". */
  model?: string;
  /** Thinking level for this agent. Honored even when a model is pinned. */
  effort?: WorkflowEffort;
  /** Wall-clock limit for this agent, in seconds. A timeout fails just this agent. */
  timeoutSeconds?: number;
  isolation?: "worktree";
  agentType?: string;
}

interface RuntimeState {
  currentPhase?: string;
  logs: string[];
  phases: string[];
  agentCount: number;
  nextRunId: number;
  spent: number;
}

const NONDETERMINISM_ERROR =
  "Workflow scripts must be deterministic: Date.now()/Math.random()/new Date() are unavailable";

export async function runWorkflow<T = unknown>(
  script: string,
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunResult<T>> {
  const started = Date.now();
  const { meta, body } = parseWorkflowScript(script);
  const state: RuntimeState = { logs: [], phases: [], agentCount: 0, nextRunId: 0, spent: 0 };
  // An out-of-process agent is required; without one this throws.
  if (!options.agent) throw new Error("runWorkflow: options.agent is required");
  const agentRunner = options.agent;
  // NaN is not a width request, so it falls back to the default; Infinity is one ("as wide as
  // allowed") and clamps to the ceiling like any oversized number.
  const requestedConcurrency = options.concurrency;
  // A runner that cannot survive arbitrary width says so, and that wins over any request.
  const runnerCeiling = (agentRunner as { maxSafeConcurrency?: number }).maxSafeConcurrency;
  const concurrency = Math.max(
    1,
    Math.min(
      typeof requestedConcurrency === "number" && !Number.isNaN(requestedConcurrency)
        ? Math.floor(requestedConcurrency)
        : DEFAULT_CONCURRENT_AGENTS,
      MAX_CONCURRENT_AGENTS,
      typeof runnerCeiling === "number" && runnerCeiling >= 1 ? Math.floor(runnerCeiling) : MAX_CONCURRENT_AGENTS,
    ),
  );
  const limiter = createLimiter(concurrency);
  const pendingAgentRuns = new Set<Promise<unknown>>();

  const log = (message: string) => {
    const text = String(message);
    state.logs.push(text);
    options.onLog?.(text);
  };

  const phase = (title: unknown) => {
    const text = requireString(title, "phase title");
    state.currentPhase = text;
    if (!state.phases.includes(text)) state.phases.push(text);
    options.onPhase?.(text);
  };

  const budget = Object.freeze({
    total: options.tokenBudget ?? null,
    spent: () => state.spent,
    remaining: () => (options.tokenBudget == null ? Infinity : Math.max(0, options.tokenBudget - state.spent)),
  });

  const throwIfAborted = () => {
    if (options.signal?.aborted) throw new Error("workflow aborted");
  };

  const agent = async (prompt: unknown, agentOptions: unknown = {}) => {
    throwIfAborted();
    if (budget.total !== null && budget.remaining() <= 0) throw new Error("workflow token budget exhausted");
    const taskPrompt = requireString(prompt, "agent prompt");
    const normalizedOptions = normalizeAgentOptions(agentOptions);
    const assignedPhase = normalizedOptions.phase ?? state.currentPhase;
    const requestedLabel = normalizedOptions.label?.trim();
    const selectedModel = normalizedOptions.model ?? options.defaultModel;
    const selectedEffort = normalizedOptions.effort ?? options.defaultEffort;
    const selectedTimeoutMs =
      normalizedOptions.timeoutSeconds !== undefined
        ? Math.round(normalizedOptions.timeoutSeconds * 1000)
        : options.defaultTimeoutSeconds !== undefined
          ? Math.round(options.defaultTimeoutSeconds * 1000)
          : (options.timeoutMs ?? DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS);
    const runId = ++state.nextRunId;
    const run = limiter(async () => {
      state.agentCount++;
      const label = requestedLabel || defaultAgentLabel(assignedPhase, state.agentCount);
      options.onAgentStart?.({
        runId,
        label,
        phase: assignedPhase,
        prompt: taskPrompt,
        model: selectedModel,
        effort: selectedEffort,
      });
      try {
        throwIfAborted();
        const result = await agentRunner.run(taskPrompt, {
          label,
          schema: normalizedOptions.schema,
          signal: options.signal,
          model: selectedModel,
          thinkingLevel: selectedEffort,
          timeoutMs: selectedTimeoutMs,
          onProgress(event) {
            options.onAgentProgress?.({ runId, label, phase: assignedPhase, activity: event.activity });
          },
          instructions: buildAgentInstructions(assignedPhase, normalizedOptions),
        } as any);
        throwIfAborted();
        state.spent += estimateTokens(result);
        options.onAgentEnd?.({ runId, label, phase: assignedPhase, result });
        return result;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        log(`agent ${label} failed: ${message}`);
        options.onAgentEnd?.({ runId, label, phase: assignedPhase, result: null, error: message });
        return null;
      }
    });
    pendingAgentRuns.add(run);
    run.then(
      () => pendingAgentRuns.delete(run),
      () => pendingAgentRuns.delete(run),
    );
    return run;
  };

  const parallel = async (thunks: Array<() => Promise<unknown>>) => {
    throwIfAborted();
    if (!Array.isArray(thunks)) throw new TypeError("parallel() expects an array of functions");
    if (thunks.some((thunk) => typeof thunk !== "function")) {
      throw new TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
    }
    return Promise.all(
      thunks.map(async (thunk, index) => {
        try {
          return await thunk();
        } catch (error) {
          if (options.signal?.aborted) throw error;
          log(`parallel[${index}] failed: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        }
      }),
    );
  };

  const pipeline = async (
    items: unknown[],
    ...stages: Array<(prev: unknown, original: unknown, index: number) => unknown>
  ) => {
    throwIfAborted();
    if (!Array.isArray(items)) throw new TypeError("pipeline() expects an array as the first argument");
    if (stages.some((stage) => typeof stage !== "function")) {
      throw new TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)");
    }
    return Promise.all(
      items.map(async (item, index) => {
        let value: unknown = item;
        for (const stage of stages) {
          try {
            throwIfAborted();
            value = await stage(value, item, index);
            throwIfAborted();
          } catch (error) {
            if (options.signal?.aborted) throw error;
            log(`pipeline[${index}] failed: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          }
        }
        return value;
      }),
    );
  };

  // A vm context is its own realm, so JSON/Array/Object/Set/Map/Promise already exist inside it.
  // Only the workflow API is injected, and the realm's own nondeterministic globals are replaced
  // below -- host intrinsics are deliberately not passed in so nothing here can mutate them.
  const context = vm.createContext({
    agent,
    parallel,
    pipeline,
    log,
    phase,
    args: options.args,
    cwd: options.cwd ?? process.cwd(),
    process: Object.freeze({ cwd: () => options.cwd ?? process.cwd() }),
    budget,
    console: {
      log,
      info: log,
      warn: (m: unknown) => log(`[warn] ${String(m)}`),
      error: (m: unknown) => log(`[error] ${String(m)}`),
    },
  });
  denyNondeterministicGlobals(context);

  const wrapped = `(async () => {\n${body}\n})()`;
  const result = await new vm.Script(wrapped, { filename: `${meta.name || "workflow"}.js` }).runInContext(context);
  await Promise.allSettled([...pendingAgentRuns]);
  assertStructuredCloneable(result, "workflow result");
  return {
    meta,
    result: result as T,
    logs: state.logs,
    phases: state.phases,
    agentCount: state.agentCount,
    durationMs: Date.now() - started,
  };
}

/**
 * Replace the sandbox realm's nondeterministic globals with throwing stubs.
 *
 * `Date.now()`, `new Date()` and `Math.random()` are rejected.
 * Without a parser dependency the same guarantee is enforced at run time, which also catches
 * dynamic forms such as `globalThis["Da" + "te"]`. Prompt text that merely mentions these APIs
 * stays legal, because nothing is inspected statically.
 */
function denyNondeterministicGlobals(context: vm.Context): void {
  const realm = vm.runInContext("globalThis", context) as Record<string, unknown>;

  const deny = () => {
    throw new Error(NONDETERMINISM_ERROR);
  };

  const dateStub = function DateStub(): never {
    deny();
  } as unknown as Record<string, unknown>;
  dateStub.now = deny;
  dateStub.parse = deny;
  dateStub.UTC = deny;
  realm.Date = dateStub;

  const realmMath = realm.Math as Record<string, unknown> | undefined;
  // Safe to mutate: this is the vm realm's own Math, not the host's.
  if (realmMath) realmMath.random = deny;

  delete realm.performance;
}

function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, name);
}

function optionalEffort(value: unknown, name: string): WorkflowEffort | undefined {
  const text = optionalString(value, name);
  if (text === undefined) return undefined;
  if (!WORKFLOW_EFFORT_LEVELS.includes(text as WorkflowEffort)) {
    throw new TypeError(`${name} must be one of: ${WORKFLOW_EFFORT_LEVELS.join(", ")}`);
  }
  return text as WorkflowEffort;
}

function optionalPositiveNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive number of seconds`);
  }
  return value;
}

function normalizeAgentOptions(value: unknown): AgentOptions {
  if (!value || typeof value !== "object") throw new TypeError("agent options must be an object");
  const options = value as AgentOptions;
  return {
    ...options,
    label: optionalString(options.label, "agent label"),
    phase: optionalString(options.phase, "agent phase"),
    model: optionalString(options.model, "agent model"),
    effort: optionalEffort(options.effort, "agent effort"),
    timeoutSeconds: optionalPositiveNumber(options.timeoutSeconds, "agent timeoutSeconds"),
    isolation: options.isolation,
    agentType: optionalString(options.agentType, "agent type"),
  };
}

function assertStructuredCloneable(value: unknown, name: string): void {
  try {
    structuredClone(value);
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : "";
    throw new Error(
      `${name} must be structured-cloneable; did you forget to await agent(), parallel(), or pipeline()?${detail}`,
    );
  }
}

function defaultAgentLabel(phase: string | undefined, index: number): string {
  return phase ? `${phase} agent ${index}` : `agent ${index}`;
}

function buildAgentInstructions(phase: string | undefined, options: AgentOptions): string | undefined {
  const lines = [];
  if (phase) lines.push(`Workflow phase: ${phase}`);
  if (options.agentType) lines.push(`Act as workflow subagent type: ${options.agentType}`);
  if (options.isolation) lines.push(`Requested isolation: ${options.isolation}`);
  return lines.length ? lines.join("\n") : undefined;
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}
