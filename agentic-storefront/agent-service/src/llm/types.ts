import type { z } from "zod";
import type { ToolDefinition } from "../tools/registry.ts";

export interface LlmUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface LlmToolResult {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

/** One model request. `messages` are in the provider's own format. */
export interface LlmRound {
  model: string;
  usage: LlmUsage;
  /** Normalized where it matters: "max_tokens" means the output was cut off. */
  stopReason: string | null;
  outcome: "complete" | "pause" | "refusal";
  messages: unknown[];
  toolCalls: LlmToolCall[];
}

/** A single structured request with no tools, used for eval grading. */
export interface JsonRequest<T> {
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
}

export interface JsonReply<T> {
  model: string;
  usage: LlmUsage;
  stopReason: string | null;
  /** Null when the reply wasn't valid for the schema. */
  parsed: T | null;
}

/** Report trace turn (shared/evals/report/SCHEMA.md). */
export interface TraceTurn {
  role: "system" | "user" | "assistant" | "tool_call" | "tool_result";
  content: string;
  name?: string;
}

/**
 * The model API behind the agent loop. History stays in the provider's native
 * format so assistant turns go back exactly as they were returned.
 */
export interface LlmProvider {
  readonly name: string;
  userMessage(text: string): unknown;
  /** `toolChoice: "none"` makes the model answer from what it has (the loop's last allowed round). */
  round(req: { system: string; tools: ToolDefinition[]; messages: unknown[]; onText: (delta: string) => void; toolChoice?: "auto" | "none" }): Promise<LlmRound>;
  completeJson<T>(req: JsonRequest<T>): Promise<JsonReply<T>>;
  toolResults(results: LlmToolResult[]): unknown[];
  toTrace(messages: unknown[]): TraceTurn[];
}
