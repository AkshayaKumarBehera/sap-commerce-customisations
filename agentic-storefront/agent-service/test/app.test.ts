import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { lastToolResults } from "./fake-anthropic.ts";
import { chat, startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

describe("POST /api/chat", () => {
  it("runs a tool round, streams UI blocks and text, and passes the shopper token to OCC", async () => {
    const app = await startApp(occ, (params, call) =>
      call === 0
        ? { tools: [{ name: "search_products", input: { text: "camera" } }] }
        : { text: `The **EOS 450D** (1382080) at $574.88 is the best all-rounder. Results: ${lastToolResults(params).length}` },
    );
    try {
      const { status, events } = await chat(app.url, "a camera please", undefined, "shopper-token");
      assert.equal(status, 200);
      const types = events.map((e) => e.type);
      assert.equal(types[0], "session");
      assert.ok(types.includes("ui"));
      assert.deepEqual(events.filter((e) => e.type === "tool").map((e) => e.status), ["start", "done"]);
      assert.equal(types.at(-1), "done");
      assert.ok(!types.includes("notice"), "price matched the catalog, no guard notice");
      const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      assert.match(text, /Results: 1$/);

      // Request shape sent to Claude
      const first = app.fake.calls[0]!;
      assert.equal(first.model, "claude-opus-5-5");
      assert.deepEqual(first.thinking, { type: "adaptive" });
      assert.equal(first.output_config?.effort, "medium");
      assert.equal(first.fallbacks, "default");
      assert.deepEqual(first.betas, ["server-side-fallback-2026-07-01"]);
      assert.equal(first.tools?.length, 7);
      const sys = first.system as { cache_control?: unknown }[];
      assert.deepEqual(sys[0]!.cache_control, { type: "ephemeral" });

      const i = occ.requests.findLastIndex((r) => r.pathname.endsWith("/products/search"));
      assert.equal(occ.authHeaders[i], "Bearer shopper-token");
    } finally {
      await app.close();
    }
  });

  it("keeps history across turns in one session (append-only)", async () => {
    const app = await startApp(occ, (_p, call) => ({ text: `reply ${call}` }));
    try {
      const first = await chat(app.url, "hello");
      const sessionId = first.events[0]!.sessionId as string;
      await chat(app.url, "again", sessionId);
      const second = app.fake.calls[1]!;
      assert.equal(second.messages.length, 3); // user, assistant, user
      assert.equal(second.messages[0]!.content, "hello");
    } finally {
      await app.close();
    }
  });

  it("warns when the reply contains a price no tool returned", async () => {
    const app = await startApp(occ, (_p, call) =>
      call === 0 ? { tools: [{ name: "search_products", input: { text: "camera" } }] } : { text: "The EOS 450D is only $499.00 today!" },
    );
    try {
      const { events } = await chat(app.url, "cheap camera");
      const notice = events.find((e) => e.type === "notice");
      assert.equal(notice?.level, "warn");
    } finally {
      await app.close();
    }
  });

  it("rolls back history on refusal and on API failure", async () => {
    let mode: "refuse" | "throw" | "ok" = "refuse";
    // Zero cooldown: the message after a failure goes back to the model.
    const app = await startApp(occ, () => (mode === "refuse" ? { refusal: true } : mode === "throw" ? { throws: new Error("boom") } : { text: "ok" }), {
      llmCooldownMs: 0,
    });
    try {
      const r1 = await chat(app.url, "first");
      const sessionId = r1.events[0]!.sessionId as string;
      assert.ok(r1.events.some((e) => e.type === "notice"));
      mode = "throw";
      const r2 = await chat(app.url, "second", sessionId);
      // A failed model call falls back to a catalog answer instead of an error.
      assert.ok(!r2.events.some((e) => e.type === "error"));
      assert.ok(r2.events.some((e) => e.type === "notice" && String(e.text).includes("AI assistant is unavailable")));
      mode = "ok";
      await chat(app.url, "third", sessionId);
      const last = app.fake.calls.at(-1)!;
      assert.equal(last.messages.length, 1, "failed turns left no trace in history");
      assert.equal(last.messages[0]!.content, "third");
    } finally {
      await app.close();
    }
  });

  it("stops after the tool-round cap", async () => {
    const app = await startApp(occ, () => ({ tools: [{ name: "find_stores", input: { location: "Tokyo" } }] }), { maxToolRoundsPerTurn: 2 });
    try {
      const { events } = await chat(app.url, "loop forever");
      assert.equal(app.fake.calls.length, 2);
      assert.ok(events.some((e) => e.type === "notice" && e.level === "warn"));
    } finally {
      await app.close();
    }
  });

  it("asks for an answer without tools on the last allowed round", async () => {
    const app = await startApp(
      occ,
      (params) =>
        (params as { tool_choice?: { type: string } }).tool_choice?.type === "none"
          ? { text: "Closest options so far: the Micro Webcam." }
          : { tools: [{ name: "find_stores", input: { location: "Tokyo" } }] },
      { maxToolRoundsPerTurn: 3 },
    );
    try {
      const { events } = await chat(app.url, "something for my home office");
      assert.deepEqual(
        app.fake.calls.map((c) => (c as { tool_choice?: { type: string } }).tool_choice?.type),
        [undefined, undefined, "none"],
      );
      const systemText = (c: unknown) => JSON.stringify((c as { system: unknown }).system);
      assert.match(systemText(app.fake.calls[2]), /no more tool calls are possible/);
      assert.doesNotMatch(systemText(app.fake.calls[0]), /no more tool calls are possible/);
      assert.ok(!events.some((e) => e.type === "notice" && e.level === "warn"));
      assert.match(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /Micro Webcam/);
    } finally {
      await app.close();
    }
  });

  it("redirects product links to the storefront", async () => {
    const app = await startApp(occ, () => ({ text: "x" }));
    try {
      const res = await fetch(`${app.url}/product/489702`, { redirect: "manual" });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "http://shop.test/product/489702");
      assert.equal((await fetch(`${app.url}/product/a/b`, { redirect: "manual" })).status, 404);
    } finally {
      await app.close();
    }
  });

  it("allows same-origin and listed origins, rejects others", async () => {
    const app = await startApp(occ, () => ({ text: "x" }), { allowedOrigins: ["http://shop.test"] });
    try {
      const post = (origin: string) =>
        fetch(`${app.url}/api/chat`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) });
      assert.equal((await post(app.url)).status, 200);
      assert.equal((await post("http://shop.test")).status, 200);
      assert.equal((await post("http://evil.test")).status, 403);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed requests", async () => {
    const app = await startApp(occ, () => ({ text: "x" }));
    try {
      const res = await fetch(`${app.url}/api/chat`, { method: "POST", body: JSON.stringify({ message: "" }) });
      assert.equal(res.status, 400);
      const panel = await fetch(`${app.url}/panel/agent-panel.js`);
      assert.equal(panel.status, 200);
    } finally {
      await app.close();
    }
  });
});
