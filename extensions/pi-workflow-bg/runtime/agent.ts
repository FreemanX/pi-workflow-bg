// Shared kernel the out-of-process path needs: option/event types, the two constants,
// formatDuration, and the minimal WorkflowAgent interface runWorkflow drives.
// All imports are type-only: this module has no runtime dependencies beyond its two
// constants and formatDuration.
import {
  type CreateAgentSessionOptions,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

/**
 * Tools withheld from subagents because they cannot complete in a headless session.
 *
 * Subagents otherwise inherit the parent's extensions on purpose -- including `workflow` and
 * `subagent`, so a workflow can fan out recursively. The tools listed here all block on a UI
 * response that an in-memory session has no way to deliver, so a subagent that calls one hangs
 * forever: the prompt never settles, the workflow never returns, and Esc has nothing to unwind.
 */
export const HEADLESS_UNSAFE_TOOLS = ["ask_question", "question", "questionnaire"] as const;
export const DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS = 600_000;

export interface WorkflowAgentOptions {
  cwd?: string;
  /** Extra tools available to the subagent in addition to the structured output tool. */
  tools?: ToolDefinition[];
  /**
   * Override any createAgentSession option (model, authStorage, resourceLoader, etc.).
   *
   *
   * `RpcWorkflowAgent` ignores this entirely: its children build their own runtime from their own
   * settings and extensions, so model selection reaches them as `--model` instead.
   */
  session?: Partial<CreateAgentSessionOptions>;
  /** Extra system guidance prepended to every subagent task. */
  instructions?: string;
  /**
   * Parent session thinking level. Applied to subagents that neither pin a model
   * nor request an explicit level, so unpinned subagents match the parent turn.
   */
  inheritedThinkingLevel?: string;
  /**
   * Tool names withheld from subagents. Defaults to {@link HEADLESS_UNSAFE_TOOLS}.
   * Pass a list to add UI-blocking tools specific to your extensions, or `[]` to withhold nothing.
   */
  excludeTools?: string[];
  /** Default wall-clock limit per subagent run, in milliseconds. Defaults to 600 seconds. */
  timeoutMs?: number;
}

export interface AgentProgressEvent {
  activity: string;
}

export interface AgentRunOptions<TSchemaDef extends TSchema | undefined = undefined> {
  label?: string;
  schema?: TSchemaDef;
  tools?: ToolDefinition[];
  instructions?: string;
  signal?: AbortSignal;
  /** Provider-qualified model for this run, e.g. "anthropic/claude-opus-5" (also accepts an "id:level" suffix). */
  model?: string;
  /** Thinking level for this run: off, minimal, low, medium, high, xhigh, max. */
  thinkingLevel?: string;
  /** Wall-clock limit for this run, in milliseconds. Overrides the runner default. */
  timeoutMs?: number;
  /** Receives coarse turn/tool activity suitable for a parent workflow progress row. */
  onProgress?: (event: AgentProgressEvent) => void;
}

export type AgentRunResult<TSchemaDef extends TSchema | undefined> = TSchemaDef extends TSchema
  ? Static<TSchemaDef>
  : string;

/** Shared with `RpcWorkflowAgent` so both runners word an identical timeout identically. */
export function formatDuration(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

/**
 * Minimal agent surface runWorkflow drives.
 */
export interface WorkflowAgent {
  run<TSchemaDef extends TSchema | undefined = undefined>(
    prompt: string,
    options?: AgentRunOptions<TSchemaDef>,
  ): Promise<AgentRunResult<TSchemaDef>>;
}
