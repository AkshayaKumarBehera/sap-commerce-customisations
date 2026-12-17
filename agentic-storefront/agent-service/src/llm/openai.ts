import OpenAI from "openai";
import type { Config } from "../config.ts";
import { jsonSchemaOf, parseJsonReply } from "./json.ts";
import type { JsonReply, JsonRequest, LlmProvider, LlmRound, LlmToolResult, TraceTurn } from "./types.ts";

type Item = OpenAI.Responses.ResponseInputItem;

export class OpenAIProvider implements LlmProvider {
  readonly name = "openai";

  // Credentials resolve from OPENAI_API_KEY.
  constructor(
    private readonly cfg: Config,
    private readonly client: OpenAI = new OpenAI(),
  ) {}

  userMessage(text: string): Item {
    return { role: "user", content: text };
  }

  async round({ system, tools, messages, onText, toolChoice }: Parameters<LlmProvider["round"]>[0]): Promise<LlmRound> {
    const { cfg } = this;
    const stream = await this.client.responses.create({
      model: cfg.model,
      instructions: system,
      input: messages as Item[],
      // Registry zod schemas have optional fields, which strict mode rejects; inputs are validated there.
      tools: tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.input_schema, strict: false })),
      ...(toolChoice === "none" ? { tool_choice: "none" as const } : {}),
      stream: true,
      // Don't retain shopper conversations; history is resent each request, so
      // reasoning items travel with it in encrypted form.
      store: false,
      ...(cfg.openaiReasoningEffort
        ? { reasoning: { effort: cfg.openaiReasoningEffort }, include: ["reasoning.encrypted_content" as const] }
        : {}),
    });

    let response: OpenAI.Responses.Response | undefined;
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") onText(event.delta);
      else if (event.type === "response.completed" || event.type === "response.incomplete") response = event.response;
      else if (event.type === "response.failed") throw new Error(`OpenAI response failed: ${event.response.error?.message ?? "unknown error"}`);
      else if (event.type === "error") throw new Error(`OpenAI stream error: ${event.message}`);
    }
    if (!response) throw new Error("OpenAI stream ended without a final response");

    const toolCalls = response.output
      .filter((i): i is OpenAI.Responses.ResponseFunctionToolCall => i.type === "function_call")
      .map((i) => ({ id: i.call_id, name: i.name, input: parseArguments(i.arguments) }));
    const incomplete = response.incomplete_details?.reason;
    const refused =
      incomplete === "content_filter" ||
      response.output.some((i) => i.type === "message" && i.content.some((c) => c.type === "refusal"));
    const cached = response.usage?.input_tokens_details.cached_tokens ?? 0;

    return {
      model: response.model,
      usage: {
        // OpenAI counts cached tokens inside input_tokens; report them separately.
        input_tokens: (response.usage?.input_tokens ?? 0) - cached,
        output_tokens: response.usage?.output_tokens ?? 0,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
      stopReason: refused ? "refusal" : incomplete === "max_output_tokens" ? "max_tokens" : (incomplete ?? (toolCalls.length ? "tool_use" : "end_turn")),
      outcome: refused ? "refusal" : "complete",
      messages: refused ? [] : response.output,
      toolCalls,
    };
  }

  async completeJson<T>({ system, user, schema, maxTokens }: JsonRequest<T>): Promise<JsonReply<T>> {
    const response = await this.client.responses.create({
      model: this.cfg.model,
      instructions: system,
      input: user,
      max_output_tokens: maxTokens,
      store: false,
      text: { format: { type: "json_schema", name: "reply", schema: jsonSchemaOf(schema), strict: true } },
      ...(this.cfg.openaiReasoningEffort ? { reasoning: { effort: this.cfg.openaiReasoningEffort } } : {}),
    });
    const cached = response.usage?.input_tokens_details.cached_tokens ?? 0;
    const refused = response.output.some((i) => i.type === "message" && i.content.some((c) => c.type === "refusal"));
    return {
      model: response.model,
      usage: {
        input_tokens: (response.usage?.input_tokens ?? 0) - cached,
        output_tokens: response.usage?.output_tokens ?? 0,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
      stopReason: refused ? "refusal" : (response.incomplete_details?.reason ?? "end_turn"),
      parsed: parseJsonReply(response.output_text, schema),
    };
  }

  toolResults(results: LlmToolResult[]): Item[] {
    return results.map((r) => ({ type: "function_call_output", call_id: r.tool_use_id, output: r.content }));
  }

  toTrace(messages: unknown[]): TraceTurn[] {
    const out: TraceTurn[] = [];
    for (const m of messages as Item[]) {
      if ("role" in m && "content" in m && typeof m.content === "string") {
        out.push({ role: m.role === "user" ? "user" : "assistant", content: m.content });
      } else if (m.type === "message" && m.role === "assistant") {
        for (const c of (m as OpenAI.Responses.ResponseOutputMessage).content) {
          if (c.type === "output_text" && c.text.trim()) out.push({ role: "assistant", content: c.text });
        }
      } else if (m.type === "function_call") {
        out.push({ role: "tool_call", name: m.name, content: m.arguments });
      } else if (m.type === "function_call_output") {
        out.push({ role: "tool_result", content: String(m.output) });
      }
    }
    return out;
  }
}

/** Unparseable arguments pass through as a string, which the registry's schema check rejects. */
function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
