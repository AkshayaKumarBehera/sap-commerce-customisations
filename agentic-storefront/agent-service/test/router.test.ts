import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { answerWithoutModel, isCartOrAccountRequest, parsePriceRange } from "../src/agent/direct.ts";
import { HealthMonitor } from "../src/agent/health.ts";
import type { AgentEvent } from "../src/agent/loop.ts";
import { chooseRoute, llmFailureReason } from "../src/agent/router.ts";
import { OccClient } from "../src/occ/client.ts";
import type { CatalogSearch, IndexHit } from "../src/search/catalog-index.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { semanticSearchTool } from "../src/tools/semantic.ts";
import { chat, startApp, testConfig } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

const downClient = () => new OccClient(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" }));
const index = (hits: Partial<IndexHit>[]): CatalogSearch => ({
  async query() {
    return hits.map((h, i) => ({ kind: "description", text: "t", distance: i / 10, name: `Product ${h.code}`, brand: "", categories: [], indexedPrice: 100, ...h }) as IndexHit);
  },
  async builtAt() {
    return "2026-11-27T07:00:00Z";
  },
});
const collect = () => {
  const events: AgentEvent[] = [];
  return { events, emit: (e: AgentEvent) => void events.push(e), text: () => events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("") };
};

describe("router", () => {
  it("picks who answers from model and Commerce health", () => {
    assert.equal(chooseRoute({ llmUp: true, commerceUp: true, index: true }), "agent");
    assert.equal(chooseRoute({ llmUp: true, commerceUp: false, index: true }), "agent_index_only");
    assert.equal(chooseRoute({ llmUp: true, commerceUp: false, index: false }), "agent");
    assert.equal(chooseRoute({ llmUp: false, commerceUp: true, index: false }), "catalog_direct");
    assert.equal(chooseRoute({ llmUp: false, commerceUp: false, index: true }), "catalog_direct");
    assert.equal(chooseRoute({ llmUp: false, commerceUp: false, index: false }), "unavailable");
  });

  it("gives shopper-safe failure reasons", () => {
    const withStatus = (status: number) => Object.assign(new Error("x"), { status });
    assert.equal(llmFailureReason(withStatus(429)), "busy or out of quota");
    assert.equal(llmFailureReason(withStatus(401)), "not authorised");
    assert.equal(llmFailureReason(withStatus(503)), "service error");
    assert.equal(llmFailureReason(withStatus(400)), "request rejected");
    assert.equal(llmFailureReason(new Error("ECONNREFUSED")), "not reachable");
  });

  it("reads price ranges out of shopper text", () => {
    assert.deepEqual(parsePriceRange("camera under $200"), { maxPrice: 200, query: "camera" });
    assert.deepEqual(parsePriceRange("want to buy a camera with a price of $200"), { minPrice: 160, maxPrice: 240, query: "want to buy a camera" });
    assert.deepEqual(parsePriceRange("tripod between $20 and 50"), { minPrice: 20, maxPrice: 50, query: "tripod" });
    assert.deepEqual(parsePriceRange("lens $100-$300"), { minPrice: 100, maxPrice: 300, query: "lens" });
    assert.deepEqual(parsePriceRange("camera over 500"), { minPrice: 500, query: "camera" });
    assert.deepEqual(parsePriceRange("compact camera for travel"), { query: "compact camera for travel" });
  });
});

describe("health monitor", () => {
  it("skips the model for the cooldown after a failure, then tries again", () => {
    let t = 1000;
    const h = new HealthMonitor(new OccClient(testConfig(occ)), 60_000, () => t);
    assert.equal(h.llmUp(), true);
    h.llmFailed("busy or out of quota");
    assert.equal(h.llmUp(), false);
    t += 60_000;
    assert.equal(h.llmUp(), true);
  });

  it("uses recent real Commerce calls, and probes when there are none", async () => {
    const client = new OccClient(testConfig(occ));
    const h = new HealthMonitor(client, 60_000);
    const before = occ.requests.length;
    assert.equal(await h.commerceUp(), true, "probe reaches the mock");
    assert.equal(occ.requests.length, before + 1);
    assert.equal(await h.commerceUp(), true);
    assert.equal(occ.requests.length, before + 1, "recent result reused, no second probe");
    assert.equal(await new HealthMonitor(downClient(), 60_000).commerceUp(), false);
  });
});

describe("answer without the model", () => {
  it("uses the vector index with live Commerce prices and stock", async () => {
    const client = new OccClient(testConfig(occ));
    const tools = new ToolRegistry([...catalogTools, semanticSearchTool(index([{ code: "2934297" }, { code: "1934793" }]))]);
    const out = collect();
    const r = await answerWithoutModel({ occ: client, tools }, "small camera under $200", {}, out.emit, { commerceUp: true, reason: "AI down" });
    assert.deepEqual(r, { source: "vector", products: 2 });
    assert.match(out.text(), /closest catalog matches for "small camera" up to \$200/);
    assert.match(out.text(), /\*\*DSC-W180 Cyber-shot\*\* \(2934297\): \$149\.00, Out of stock/);
    assert.ok(out.events.some((e) => e.type === "ui"));
    assert.ok(out.events.some((e) => e.type === "notice" && e.text === "AI down"));
  });

  it("falls back to keyword search when there is no index", async () => {
    const out = collect();
    const r = await answerWithoutModel({ occ: new OccClient(testConfig(occ)), tools: new ToolRegistry(catalogTools) }, "I want to buy a camera", {}, out.emit, {
      commerceUp: true,
      reason: "AI down",
    });
    assert.equal(r.source, "keyword");
    const search = occ.requests.findLast((u) => u.pathname.endsWith("/products/search"));
    assert.equal(search!.searchParams.get("query"), "camera", "filler words stripped for keyword search");
  });

  it("declines cart, voucher and account requests instead of searching for their words", async () => {
    for (const m of [
      "Show my saved carts.",
      "Restore the Weekend kit cart, then remove the tripods from it.",
      "What's in my cart?",
      "add two Flexi-Tripods to the cart",
      "Apply voucher SAVE10 please",
      "Save my cart as Weekend kit",
      "I want to check out",
      "where is my order?",
      "What's the status of my latest order?",
      "show my recent orders",
      "where's my parcel",
      "place the order",
    ])
      assert.ok(isCartOrAccountRequest(m), m);
    for (const m of ["camera for travel under $300", "do you sell drones?", "tripod for a DSLR", "compare the EOS 450D and 500D", "memory card in stock at Hatchobori", "sort by price order", "cameras in order of zoom"])
      assert.ok(!isCartOrAccountRequest(m), m);

    const before = occ.requests.length;
    const out = collect();
    const r = await answerWithoutModel({ occ: new OccClient(testConfig(occ)), tools: new ToolRegistry(catalogTools) }, "Show my saved carts.", {}, out.emit, {
      commerceUp: true,
      reason: "AI down",
    });
    assert.deepEqual(r, { source: "none", products: 0 });
    assert.match(out.text(), /can't do cart, order or account actions right now.*Nothing in your cart or orders was changed/);
    assert.equal(occ.requests.length, before, "no search");
    assert.ok(!out.events.some((e) => e.type === "ui"));
  });

  it("gives dated last known prices when Commerce is down too", async () => {
    const tools = new ToolRegistry([...catalogTools, semanticSearchTool(index([{ code: "2934297", indexedPrice: 149 }]))]);
    const out = collect();
    await answerWithoutModel({ occ: downClient(), tools }, "camera", {}, out.emit, { commerceUp: false, reason: "both down" });
    assert.match(out.text(), /last known price \$149\.00 as of 2026-11-27/);
    assert.match(out.text(), /current price may differ/);
  });
});

describe("chat routing", () => {
  it("answers from the catalog when the model fails, and skips the model during the cooldown", async () => {
    const app = await startApp(occ, () => ({ throws: Object.assign(new Error("credit balance is too low"), { status: 400 }) }));
    try {
      const first = await chat(app.url, "camera");
      assert.ok(!first.events.some((e) => e.type === "error"));
      assert.ok(first.events.some((e) => e.type === "notice" && String(e.text).includes("request rejected")));
      assert.ok(first.events.some((e) => e.type === "ui"));
      const calls = app.fake.calls.length;
      await chat(app.url, "tripod");
      assert.equal(app.fake.calls.length, calls, "model not called during the cooldown");
      const health = (await (await fetch(`${app.url}/healthz`)).json()) as { llm: string; commerce: string; route: string };
      assert.deepEqual([health.llm, health.commerce, health.route], ["down", "up", "catalog_direct"]);
    } finally {
      await app.close();
    }
  });
});
