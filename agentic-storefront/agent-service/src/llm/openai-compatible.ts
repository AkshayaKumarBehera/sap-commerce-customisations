import OpenAI from "openai";
import type { Config } from "../config.ts";
import type { ToolDefinition } from "../tools/registry.ts";
import { jsonSchemaOf, parseJsonReply } from "./json.ts";
import type { JsonRequest, JsonReply, LlmProvider, LlmRound, LlmToolCall, LlmToolResult, LlmUsage, TraceTurn } from "./types.ts";

type Message = OpenAI.Chat.ChatCompletionMessageParam;

/**
 * Any model behind the Chat Completions format: Gemini, Mistral, Groq,
 * OpenRouter, Azure, or a local Ollama / vLLM server. The endpoint comes from
 * OPENAI_BASE_URL. The model must support tool calling.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly name = "openai-compatible";

  constructor(
    private readonly cfg: Config,
    // Local servers don't check the key, but the SDK requires one.
    private readonly client: OpenAI = new OpenAI({ apiKey: process.env.OPENAI_API_KEY || "not-needed" }),
  ) {}

  userMessage(text: string): Message {
    return { role: "user", content: text };
  }

  async round({ system, tools, messages, onText, toolChoice }: Parameters<LlmProvider["round"]>[0]): Promise<LlmRound> {
    const stream = await this.client.chat.completions.create({
      model: this.cfg.model,
      messages: [{ role: "system", content: system }, ...(messages as Message[])],
      tools: tools.map(toFunctionTool),
      ...(toolChoice === "none" ? { tool_choice: "none" as const } : {}),
      stream: true,
      stream_options: { include_usage: true },
      ...this.reasoning(),
    });

    let model = this.cfg.model;
    let text = "";
    let refused = false;
    let finish: string | null = null;
    let usage: OpenAI.CompletionUsage | undefined;
    // Tool calls arrive as fragments keyed by index.
    const calls = new Map<number, { id: string; name: string; args: string }>();

    for await (const chunk of stream) {
      // Gateways such as OmniRoute interleave keepalive chunks (model "keepalive",
      // no choices): only chunks with content or usage say who served the reply.
      const choice = chunk.choices?.[0];
      if (chunk.model && (choice || chunk.usage)) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      if (!choice) continue;
      finish = choice.finish_reason ?? finish;
      if (choice.delta.refusal) refused = true;
      if (choice.delta.content) {
        text += choice.delta.content;
        onText(choice.delta.content);
      }
      for (const t of choice.delta.tool_calls ?? []) {
        const call = calls.get(t.index) ?? { id: "", name: "", args: "" };
        call.id ||= t.id ?? "";
        call.name ||= t.function?.name ?? "";
        call.args += t.function?.arguments ?? "";
        calls.set(t.index, call);
      }
    }

    refused ||= finish === "content_filter";
    const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c], i) => ({ ...c, id: c.id || `call_${i}` }));
    const toolCalls: LlmToolCall[] = ordered.map((c) => ({ id: c.id, name: c.name, input: parseArguments(c.args) }));
    const assistant: Message = {
      role: "assistant",
      content: text || null,
      ...(ordered.length
        ? { tool_calls: ordered.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.args } })) }
        : {}),
    };
    return {
      model,
      usage: toUsage(usage),
      stopReason: refused ? "refusal" : finish === "length" ? "max_tokens" : toolCalls.length ? "tool_use" : "end_turn",
      outcome: refused ? "refusal" : "complete",
      messages: refused ? [] : [assistant],
      toolCalls,
    };
  }

  async completeJson<T>({ system, user, schema, maxTokens }: JsonRequest<T>): Promise<JsonReply<T>> {
    const response = await this.client.chat.completions.create({
      model: this.cfg.model,
      max_completion_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name: "reply", schema: jsonSchemaOf(schema), strict: true } },
      ...this.reasoning(),
    });
    const choice = response.choices[0];
    return {
      model: response.model || this.cfg.model,
      usage: toUsage(response.usage),
      stopReason: choice?.message.refusal || choice?.finish_reason === "content_filter" ? "refusal" : (choice?.finish_reason ?? null),
      parsed: parseJsonReply(choice?.message.content, schema),
    };
  }

  toolResults(results: LlmToolResult[]): Message[] {
    return results.map((r) => ({ role: "tool", tool_call_id: r.tool_use_id, content: r.content }));
  }

  toTrace(messages: unknown[]): TraceTurn[] {
    const out: TraceTurn[] = [];
    for (const m of messages as Message[]) {
      if (m.role === "user" && typeof m.content === "string") out.push({ role: "user", content: m.content });
      else if (m.role === "tool") out.push({ role: "tool_result", content: String(m.content) });
      else if (m.role === "assistant") {
        if (typeof m.content === "string" && m.content.trim()) out.push({ role: "assistant", content: m.content });
        for (const t of m.tool_calls ?? []) {
          if (t.type === "function") out.push({ role: "tool_call", name: t.function.name, content: t.function.arguments });
        }
      }
    }
    return out;
  }

  private reasoning() {
    return this.cfg.openaiReasoningEffort ? { reasoning_effort: this.cfg.openaiReasoningEffort } : {};
  }
}

function toFunctionTool(t: ToolDefinition): OpenAI.Chat.ChatCompletionTool {
  return { type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } };
}

function toUsage(usage: OpenAI.CompletionUsage | null | undefined): LlmUsage {
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: (usage?.prompt_tokens ?? 0) - cached,
    output_tokens: usage?.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

/** Unparseable arguments pass through as a string, which the registry's schema check rejects. */
function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return raw;
  }
}
