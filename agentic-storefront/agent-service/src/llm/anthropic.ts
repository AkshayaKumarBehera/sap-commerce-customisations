import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Config } from "../config.ts";
import type { JsonReply, JsonRequest, LlmProvider, LlmRound, LlmToolResult, TraceTurn } from "./types.ts";

const MAX_JSON_RETRIES = 2;

type Param = Anthropic.Beta.Messages.BetaMessageParam;

export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";

  // Credentials resolve from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  constructor(
    private readonly cfg: Config,
    private readonly client: Anthropic = new Anthropic(),
  ) {}

  userMessage(text: string): Param {
    return { role: "user", content: text };
  }

  async round({ system, tools, messages, onText, toolChoice }: Parameters<LlmProvider["round"]>[0]): Promise<LlmRound> {
    const { cfg } = this;
    for (let jsonRetries = 0; ; jsonRetries++) {
      const stream = this.client.beta.messages.stream({
        model: cfg.model,
        max_tokens: 64000,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools: tools as Anthropic.Beta.Messages.BetaTool[],
        ...(toolChoice === "none" ? { tool_choice: { type: "none" as const } } : {}),
        messages: messages as Param[],
        thinking: { type: "adaptive" },
        output_config: { effort: cfg.effort },
        ...(cfg.fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      });
      stream.on("text", onText);

      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        message = await stream.finalMessage();
      } catch (err) {
        // With eager input streaming, an unparseable tool input rejects here;
        // re-issue that request. API errors propagate to the caller.
        if (err instanceof Anthropic.APIError || jsonRetries >= MAX_JSON_RETRIES) throw err;
        continue;
      }

      const refused = message.stop_reason === "refusal";
      return {
        model: message.model,
        usage: {
          input_tokens: message.usage.input_tokens,
          output_tokens: message.usage.output_tokens,
          cache_read_input_tokens: message.usage.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: message.usage.cache_creation_input_tokens ?? 0,
        },
        stopReason: message.stop_reason,
        outcome: refused ? "refusal" : message.stop_reason === "pause_turn" ? "pause" : "complete",
        messages: refused ? [] : [{ role: "assistant", content: message.content }],
        toolCalls: message.content
          .filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use")
          .map((b) => ({ id: b.id, name: b.name, input: b.input })),
      };
    }
  }

  async completeJson<T>({ system, user, schema, maxTokens }: JsonRequest<T>): Promise<JsonReply<T>> {
    const response = await this.client.messages.parse({
      model: this.cfg.model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { format: zodOutputFormat(schema) },
    });
    return {
      model: response.model,
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
      },
      stopReason: response.stop_reason,
      parsed: (response.parsed_output as T | null | undefined) ?? null,
    };
  }

  toolResults(results: LlmToolResult[]): Param[] {
    return [{ role: "user", content: results.map((r) => ({ type: "tool_result" as const, ...r })) }];
  }

  toTrace(messages: unknown[]): TraceTurn[] {
    const out: TraceTurn[] = [];
    for (const m of messages as Param[]) {
      if (typeof m.content === "string") {
        out.push({ role: m.role, content: m.content });
        continue;
      }
      for (const b of m.content ?? []) {
        if (b.type === "text" && b.text.trim()) out.push({ role: m.role, content: b.text });
        else if (b.type === "tool_use") out.push({ role: "tool_call", name: b.name, content: JSON.stringify(b.input, null, 2) });
        else if (b.type === "tool_result") {
          const c = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
          out.push({ role: "tool_result", content: b.is_error ? `[error] ${c}` : c });
        }
        // Thinking blocks are returned empty (display "omitted"); nothing to show.
      }
    }
    return out;
  }
}
