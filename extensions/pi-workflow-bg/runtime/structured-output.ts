import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

export interface StructuredOutputCapture<T = unknown> {
  value: T | undefined;
  called: boolean;
}

export interface StructuredOutputToolOptions<TSchemaDef extends TSchema> {
  schema: TSchemaDef;
  capture: StructuredOutputCapture<Static<TSchemaDef>>;
  name?: string;
}

export const STRUCTURED_OUTPUT_TOOL_NAME = "structured_output";
export const STRUCTURED_OUTPUT_LABEL = "Structured Output";
export const STRUCTURED_OUTPUT_DESCRIPTION = "Return the final machine-readable result for this subagent task.";
export const STRUCTURED_OUTPUT_PROMPT_SNIPPET = "Return final machine-readable output";

/**
 * Tool-level guidelines for the structured output channel.
 *
 * Shared so the generated out-of-process child extension cannot drift from the tool.
 */
export function structuredOutputGuidelines(name: string = STRUCTURED_OUTPUT_TOOL_NAME): string[] {
  return [
    `${name} is the final answer channel for this task; call ${name} exactly once when done.`,
    `Do not write a prose final answer after calling ${name}.`,
  ];
}

/**
 * Prompt-level output contract appended to every schema-bearing subagent task.
 *
 * Shared by {@link WorkflowAgent} and `RpcWorkflowAgent`: three copies of this contract in three
 * files is exactly how runners come to disagree about what a
 * structured run is allowed to do.
 */
export function structuredOutputContract(name: string = STRUCTURED_OUTPUT_TOOL_NAME): string {
  return [
    "Final output contract:",
    `- Your final action MUST be a ${name} tool call.`,
    `- The ${name} arguments are the return value of this subagent.`,
    `- Do not emit a prose final answer instead of ${name}.`,
    `- If you need to inspect files or run commands first, do so, then call ${name} exactly once.`,
  ].join("\n");
}

/**
 * Create a terminating tool that captures validated params as the subagent result.
 *
 * Pi validates `params` against `schema` before execute() is called. Returning
 * `terminate: true` lets the subagent finish on this tool call without paying for
 * an extra assistant follow-up turn.
 */
export function createStructuredOutputTool<TSchemaDef extends TSchema>({
  schema,
  capture,
  name = STRUCTURED_OUTPUT_TOOL_NAME,
}: StructuredOutputToolOptions<TSchemaDef>): ToolDefinition<TSchemaDef, Static<TSchemaDef>> {
  return defineTool({
    name,
    label: STRUCTURED_OUTPUT_LABEL,
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    promptSnippet: STRUCTURED_OUTPUT_PROMPT_SNIPPET,
    promptGuidelines: structuredOutputGuidelines(name),
    parameters: schema,
    async execute(_toolCallId, params) {
      capture.value = params;
      capture.called = true;
      return {
        content: [{ type: "text", text: "Structured output received." }],
        details: params,
        terminate: true,
      };
    },
  });
}
