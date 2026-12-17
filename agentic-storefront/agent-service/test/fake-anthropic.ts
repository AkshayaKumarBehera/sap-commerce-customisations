// Scripted stand-in for the Anthropic client so the loop, SSE and panel can be
// exercised without API calls. Implements only what loop.ts uses:
// beta.messages.stream(params) -> { on("text"), finalMessage() }.
import type Anthropic from "@anthropic-ai/sdk";

export type ScriptStep =
  | { text: string }
  | { tools: { name: string; input: unknown }[]; text?: string }
  | { refusal: true }
  | { throws: Error };

type Params = Anthropic.Beta.Messages.MessageCreateParamsStreaming;
export type Script = (params: Params, call: number) => ScriptStep;

export interface FakeAnthropic {
  client: Anthropic;
  calls: Params[];
}

export function fakeAnthropic(script: Script): FakeAnthropic {
  const calls: Params[] = [];
  let toolId = 0;
  const stream = (params: Params) => {
    // Snapshot: the loop mutates the same messages array after the call.
    calls.push({ ...params, messages: [...params.messages] });
    const step = script(params, calls.length - 1);
    const textHandlers: ((delta: string) => void)[] = [];
    return {
      on(event: string, cb: (delta: string) => void) {
        if (event === "text") textHandlers.push(cb);
        return this;
      },
      async finalMessage() {
        if ("throws" in step) throw step.throws;
        const content: unknown[] = [];
        const text = "refusal" in step ? undefined : step.text;
        if (text) {
          for (const chunk of text.match(/.{1,12}/gs) ?? []) for (const h of textHandlers) h(chunk);
          content.push({ type: "text", text, citations: null });
        }
        if ("tools" in step) {
          for (const t of step.tools) content.push({ type: "tool_use", id: `toolu_${++toolId}`, name: t.name, input: t.input });
        }
        return {
          id: `msg_${calls.length}`,
          type: "message",
          role: "assistant",
          model: params.model,
          content,
          stop_reason: "refusal" in step ? "refusal" : "tools" in step ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        };
      },
    };
  };
  return { client: { beta: { messages: { stream } } } as unknown as Anthropic, calls };
}

/** Tool results the model received in the latest request. */
export function lastToolResults(params: Params): { content: string; is_error?: boolean }[] {
  const last = params.messages.at(-1);
  if (!last || typeof last.content === "string") return [];
  return (last.content as { type: string; content?: string; is_error?: boolean }[])
    .filter((b) => b.type === "tool_result")
    .map((b) => ({ content: String(b.content), is_error: b.is_error }));
}
