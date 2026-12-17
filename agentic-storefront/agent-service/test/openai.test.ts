import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type OpenAI from "openai";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { OpenAIProvider } from "../src/llm/openai.ts";
import { OccClient } from "../src/occ/client.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { chat, testConfig } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

type Step = { text: string } | { tool: { name: string; args: string } } | { refusal: true } | { fails: string };
type Params = { model: string; instructions: string; input: unknown[]; tools: { name: string; strict: boolean }[]; store: boolean; reasoning?: { effort: string }; include?: string[] };

// Scripted Responses API stream with the raw event shapes the provider reads.
function fakeOpenAI(script: (call: number) => Step) {
  const calls: Params[] = [];
  const create = async (params: Params) => {
    calls.push({ ...params, input: [...params.input] });
    const step = script(calls.length - 1);
    const output: unknown[] = [];
    if ("text" in step) output.push({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] });
    if ("refusal" in step) output.push({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "no" }] });
    if ("tool" in step) output.push({ type: "function_call", id: "f", call_id: `call_${calls.length}`, name: step.tool.name, arguments: step.tool.args });
    const response = { model: `${params.model}-2026-01-01`, output, incomplete_details: null, usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 40 } } };
    return (async function* () {
      if ("fails" in step) {
        yield { type: "response.failed", response: { error: { message: step.fails } } };
        return;
      }
      if ("text" in step) yield { type: "response.output_text.delta", delta: step.text };
      yield { type: "response.completed", response };
    })();
  };
  return { client: { responses: { create } } as unknown as OpenAI, calls };
}

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

async function start(script: (call: number) => Step, overrides = {}) {
  const cfg = testConfig(occ, { provider: "openai", model: "gpt-test", openaiReasoningEffort: "medium", ...overrides });
  const fake = fakeOpenAI(script);
  const server = createApp({ cfg, llm: new OpenAIProvider(cfg, fake.client), occ: new OccClient(cfg), tools: new ToolRegistry(catalogTools) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    fake,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("OpenAI provider", () => {
  it("runs a tool round and sends Responses API requests", async () => {
    const app = await start((call) => (call === 0 ? { tool: { name: "search_products", args: '{"text":"camera"}' } } : { text: "The EOS 450D (1382080) at $574.88 fits." }));
    try {
      const { events } = await chat(app.url, "a camera please");
      const types = events.map((e) => e.type);
      assert.ok(types.includes("ui"));
      assert.ok(!types.includes("notice"), "catalog price passes the guard");
      assert.equal(types.at(-1), "done");

      const [first, second] = app.fake.calls;
      assert.equal(first!.model, "gpt-test");
      assert.equal(first!.tools.length, 7);
      assert.equal(first!.tools[0]!.strict, false);
      assert.equal(first!.store, false);
      assert.deepEqual(first!.reasoning, { effort: "medium" });
      assert.deepEqual(first!.include, ["reasoning.encrypted_content"]);
      assert.match(first!.instructions, /shopping assistant/);
      const items = second!.input as { type?: string; call_id?: string; output?: string }[];
      assert.equal(items[1]!.type, "function_call");
      assert.equal(items[2]!.type, "function_call_output");
      assert.equal(items[2]!.call_id, "call_1");
      assert.match(items[2]!.output!, /1382080/);
    } finally {
      await app.close();
    }
  });

  it("omits reasoning settings when no effort is configured", async () => {
    const app = await start(() => ({ text: "hi" }), { openaiReasoningEffort: undefined });
    try {
      await chat(app.url, "hello");
      assert.equal(app.fake.calls[0]!.reasoning, undefined);
      assert.equal(app.fake.calls[0]!.include, undefined);
    } finally {
      await app.close();
    }
  });

  it("returns unparseable tool arguments to the model as a tool error", async () => {
    const app = await start((call) => (call === 0 ? { tool: { name: "search_products", args: '{"text":' } } : { text: "ok" }));
    try {
      await chat(app.url, "camera");
      const items = app.fake.calls[1]!.input as { type?: string; output?: string }[];
      assert.match(items.find((i) => i.type === "function_call_output")!.output!, /Invalid input/);
    } finally {
      await app.close();
    }
  });

  it("rolls back history on refusal and on a failed response", async () => {
    let step: Step = { refusal: true };
    const app = await start(() => step, { llmCooldownMs: 0 });
    try {
      const r1 = await chat(app.url, "first");
      const sessionId = r1.events[0]!.sessionId as string;
      assert.ok(r1.events.some((e) => e.type === "notice"));
      step = { fails: "server_error" };
      const r2 = await chat(app.url, "second", sessionId);
      assert.ok(!r2.events.some((e) => e.type === "error"));
      assert.ok(r2.events.some((e) => e.type === "notice" && String(e.text).includes("AI assistant is unavailable")));
      step = { text: "ok" };
      await chat(app.url, "third", sessionId);
      assert.deepEqual(app.fake.calls.at(-1)!.input, [{ role: "user", content: "third" }]);
    } finally {
      await app.close();
    }
  });

  it("separates cached tokens and builds a trace", async () => {
    const cfg = testConfig(occ, { provider: "openai", model: "gpt-test" });
    const fake = fakeOpenAI((call) => (call === 0 ? { tool: { name: "find_stores", args: "{}" } } : { text: "done" }));
    const llm = new OpenAIProvider(cfg, fake.client);
    const round = await llm.round({ system: "s", tools: [], messages: [], onText: () => {} });
    assert.equal(round.usage.input_tokens, 60);
    assert.equal(round.usage.cache_read_input_tokens, 40);
    assert.equal(round.stopReason, "tool_use");
    const next = await llm.round({ system: "s", tools: [], messages: [], onText: () => {} });
    const trace = llm.toTrace([llm.userMessage("hi"), ...round.messages, ...llm.toolResults([{ tool_use_id: "call_1", content: "r" }]), ...next.messages]);
    assert.deepEqual(trace.map((t) => t.role), ["user", "tool_call", "tool_result", "assistant"]);
  });
});

describe("LLM_PROVIDER config", () => {
  const withEnv = (vars: Record<string, string>, fn: () => void) => {
    const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, vars);
    try {
      fn();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("selects the model for the active provider", () => {
    withEnv({ LLM_PROVIDER: "openai", OPENAI_MODEL: "gpt-x" }, () => assert.equal(loadConfig().model, "gpt-x"));
    withEnv({ LLM_PROVIDER: "anthropic", ANTHROPIC_MODEL: "claude-x" }, () => assert.equal(loadConfig().model, "claude-x"));
  });

  it("rejects an unknown provider and a missing OpenAI model", () => {
    withEnv({ LLM_PROVIDER: "other" }, () => assert.throws(loadConfig, /LLM_PROVIDER/));
    withEnv({ LLM_PROVIDER: "openai", OPENAI_MODEL: "" }, () => assert.throws(loadConfig, /OPENAI_MODEL/));
  });
});

describe("openai-compatible provider", () => {
  const chunk = (delta: object, finish: string | null = null) => ({ model: "local-model", choices: [{ delta, finish_reason: finish }] });
  const fake = (steps: object[][], content = '{"ok":true}') => {
    const calls: { messages: unknown[]; tools?: unknown[]; response_format?: unknown }[] = [];
    const create = async (params: { stream?: boolean; messages: unknown[] }) => {
      calls.push({ ...params, messages: [...params.messages] });
      if (!params.stream) return { model: "local-model", choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 2 } };
      const step = steps[calls.length - 1]!;
      return (async function* () {
        yield* step;
      })();
    };
    return { client: { chat: { completions: { create } } } as unknown as OpenAI, calls };
  };

  it("assembles fragmented tool calls and feeds results back", async () => {
    const f = fake([
      [
        chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "search_products", arguments: '{"te' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'xt":"camera"}' } }] }, "tool_calls"),
        { model: "local-model", choices: [], usage: { prompt_tokens: 50, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 20 } } },
      ],
      [chunk({ content: "The EOS 450D " }), chunk({ content: "fits." }, "stop")],
    ]);
    const cfg = testConfig(occ, { provider: "openai-compatible", model: "local-model" });
    const llm = new OpenAICompatibleProvider(cfg, f.client);
    let text = "";
    const req = { system: "sys", tools: [], onText: (d: string) => void (text += d) };
    const first = await llm.round({ ...req, messages: [llm.userMessage("hi")] });
    assert.deepEqual(first.toolCalls, [{ id: "c1", name: "search_products", input: { text: "camera" } }]);
    assert.equal(first.stopReason, "tool_use");
    assert.equal(first.usage.input_tokens, 30);
    assert.equal(first.usage.cache_read_input_tokens, 20);
    const history = [llm.userMessage("hi"), ...first.messages, ...llm.toolResults([{ tool_use_id: "c1", content: "r" }])];
    const second = await llm.round({ ...req, messages: history });
    assert.equal(text, "The EOS 450D fits.");
    assert.deepEqual(f.calls[1]!.messages.at(0), { role: "system", content: "sys" });
    assert.deepEqual(f.calls[1]!.messages.at(-1), { role: "tool", tool_call_id: "c1", content: "r" });
    assert.deepEqual(llm.toTrace([...history, ...second.messages]).map((t) => t.role), ["user", "tool_call", "tool_result", "assistant"]);
  });

  it("ignores gateway keepalive chunks when recording the served model", async () => {
    const f = fake([[{ model: "keepalive" }, chunk({ content: "Hi" }, "stop"), { model: "keepalive", choices: [] }]]);
    const llm = new OpenAICompatibleProvider(testConfig(occ, { provider: "openai-compatible", model: "local-model" }), f.client);
    const round = await llm.round({ system: "sys", tools: [], messages: [llm.userMessage("hi")], onText: () => {} });
    assert.equal(round.model, "local-model");
    assert.equal(round.stopReason, "end_turn");
  });

  it("parses structured replies, including fenced JSON, and returns null when invalid", async () => {
    const schema = z.object({ ok: z.boolean() });
    const req = { system: "s", user: "u", schema, maxTokens: 100 };
    const cfg = testConfig(occ, { provider: "openai-compatible", model: "local-model" });
    assert.deepEqual((await new OpenAICompatibleProvider(cfg, fake([]).client).completeJson(req)).parsed, { ok: true });
    assert.deepEqual((await new OpenAICompatibleProvider(cfg, fake([], '```json\n{"ok":false}\n```').client).completeJson(req)).parsed, { ok: false });
    assert.equal((await new OpenAICompatibleProvider(cfg, fake([], "not json").client).completeJson(req)).parsed, null);
  });
});

describe("judge config", () => {
  it("defaults to the agent's model and can be overridden", () => {
    const vars = { LLM_PROVIDER: "openai", OPENAI_MODEL: "gpt-x", JUDGE_PROVIDER: "", JUDGE_MODEL: "" };
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    try {
      Object.assign(process.env, vars);
      assert.deepEqual(loadConfig().judge, { provider: "openai", model: "gpt-x" });
      Object.assign(process.env, { JUDGE_PROVIDER: "anthropic", JUDGE_MODEL: "claude-x" });
      assert.deepEqual(loadConfig().judge, { provider: "anthropic", model: "claude-x" });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
