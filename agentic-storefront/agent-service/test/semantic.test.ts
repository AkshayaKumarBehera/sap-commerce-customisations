import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import type { CatalogSearch, IndexFilter, IndexHit } from "../src/search/catalog-index.ts";
import { whereClause } from "../src/search/catalog-index.ts";
import { productChunks } from "../src/search/documents.ts";
import { createTools } from "../src/tools/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { semanticSearchTool } from "../src/tools/semantic.ts";
import { testConfig } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;

before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
});
after(() => occ.close());

/** Fake index: returns the given hits and records the filter it was asked for. */
function fakeIndex(hits: IndexHit[] | Error) {
  const calls: { text: string; filter: IndexFilter; limit: number }[] = [];
  const index: CatalogSearch = {
    async query(text, filter, limit) {
      calls.push({ text, filter, limit });
      if (hits instanceof Error) throw hits;
      return hits;
    },
  };
  return { index, calls };
}

const hit = (code: string, distance: number, kind: IndexHit["kind"] = "description", text = `text for ${code}`, indexedPrice = 100): IndexHit => ({
  code,
  kind,
  text,
  distance,
  name: `Product ${code}`,
  brand: "Canon",
  categories: ["Digital SLR"],
  indexedPrice,
});

async function run(index: CatalogSearch, input: unknown) {
  const registry = new ToolRegistry([semanticSearchTool(index)]);
  const exec = await registry.execute({ id: "call_1", name: "semantic_search", input }, { occ: client, req: {} });
  return { exec, forModel: JSON.parse(String(exec.result.content)) };
}

describe("index documents", () => {
  const product = {
    code: "1382080",
    name: "EOS 450D",
    summary: "12.2 MP digital SLR",
    description: "<p>Great for <b>beginners</b>.</p>",
    manufacturer: "Canon",
    price: { value: 574.88, formattedValue: "$574.88" },
    stock: { stockLevelStatus: "inStock", stockLevel: 12 },
    categories: [{ code: "578", name: "Digital SLR" }],
    classifications: [{ features: [{ name: "Megapixels", featureValues: [{ value: "12.2" }], featureUnit: { symbol: "MP" } }] }],
  };

  it("chunks description, specs and reviews with price as metadata only", () => {
    const chunks = productChunks(product, [{ headline: "Sharp", comment: "Low light is excellent", rating: 5 }]);
    assert.deepEqual(chunks.map((c) => c.id), ["1382080#description", "1382080#specs", "1382080#review-0"]);
    for (const c of chunks) {
      assert.equal(c.metadata.price, 574.88);
      assert.equal(c.metadata.brand, "Canon");
      assert.deepEqual(c.metadata.categories, ["Digital SLR"]);
      // Price and stock change often: they must never be baked into the embedded text.
      assert.doesNotMatch(c.text, /574|\$|in stock|inStock|12 units/i);
    }
    assert.match(chunks[0]!.text, /EOS 450D by Canon \(Digital SLR\)\. 12\.2 MP digital SLR Great for beginners ?\./);
    assert.match(chunks[1]!.text, /Megapixels: 12\.2 MP/);
    assert.match(chunks[2]!.text, /^Review of EOS 450D: Sharp\. Low light is excellent$/);
  });

  it("marks products without a price so price filters skip them", () => {
    const [chunk] = productChunks({ code: "X1", name: "No price" });
    assert.equal(chunk!.metadata.price, -1);
  });

  it("builds Chroma where clauses for price ranges", () => {
    assert.equal(whereClause({}), undefined);
    assert.deepEqual(whereClause({ minPrice: 100 }), { price: { $gte: 100 } });
    assert.deepEqual(whereClause({ maxPrice: 200 }), { $and: [{ price: { $lte: 200 } }, { price: { $gte: 0 } }] });
  });
});

describe("semantic_search tool", () => {
  it("groups hits by product and returns live OCC prices, stock and matched passages", async () => {
    const { index, calls } = fakeIndex([
      hit("2934297", 0.2, "review", "Review of DSC-W180: easy for my kids"),
      hit("1934793", 0.3),
      hit("2934297", 0.35, "description"),
    ]);
    const { exec, forModel } = await run(index, { query: "easy camera for kids" });
    assert.equal(calls[0]!.limit, 40, "a wider pool than shown, so category ranking has products to choose from");
    assert.deepEqual(forModel.products.map((p: { code: string }) => p.code), ["2934297", "1934793"]);
    const sony = forModel.products[0];
    assert.equal(sony.price, "$149.00");
    assert.equal(sony.stock, "Out of stock");
    assert.deepEqual(sony.categories, ["Compact Cameras"]);
    assert.deepEqual(sony.matched.map((m: { from: string }) => m.from), ["review", "description"]);
    assert.equal(exec.output?.ui?.type, "product_list");
    assert.deepEqual(exec.output?.prices.sort(), [149, 99.85].sort());
  });

  it("returns live specs with the commonly compared ones first", async () => {
    const { index } = fakeIndex([hit("1382080", 0.1)]);
    const { forModel } = await run(index, { query: "slr" });
    const specs = forModel.products[0].specs as Record<string, string>;
    assert.deepEqual(Object.keys(specs), ["Megapixels", "Weight", "Optical zoom", "Image stabilizer"]);
    assert.equal(specs.Weight, "475 g");
  });

  it("filters the index loosely but applies the exact price range to live prices", async () => {
    const { index, calls } = fakeIndex([hit("1934793", 0.1), hit("2934297", 0.2)]);
    const { forModel } = await run(index, { query: "small camera", maxPrice: 140 });
    assert.ok(Math.abs(calls[0]!.filter.maxPrice! - 161) < 1e-9);
    assert.deepEqual(forModel.products.map((p: { code: string }) => p.code), ["1934793"]);
    assert.match(forModel.note, /1 match\(es\) left out because their current price is outside the range/);
  });

  it("drops products that no longer exist in OCC", async () => {
    const { index } = fakeIndex([hit("GONE-1", 0.1), hit("1382080", 0.2)]);
    const { forModel } = await run(index, { query: "slr" });
    assert.deepEqual(forModel.products.map((p: { code: string }) => p.code), ["1382080"]);
  });

  it("points the model to search_products when the index is down", async () => {
    const { index } = fakeIndex(new Error("connect ECONNREFUSED 127.0.0.1:8000"));
    const { exec, forModel } = await run(index, { query: "camera" });
    assert.match(forModel.error, /Use search_products instead/);
    assert.equal(exec.output?.ui, undefined);
  });

  it("answers from the index with dated last known prices and no stock when Commerce is unreachable", async () => {
    const { index } = fakeIndex([hit("1382080", 0.1, "description", "text", 180), hit("2934297", 0.2, "specs", "text", 250), hit("X-NOPRICE", 0.3, "description", "text", -1)]);
    index.builtAt = async () => "2026-11-27T07:00:00.000Z";
    const down = new OccClient(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" }));
    const registry = new ToolRegistry([semanticSearchTool(index)]);
    const exec = await registry.execute({ id: "call_1", name: "semantic_search", input: { query: "slr", maxPrice: 200 } }, { occ: down, req: {} });
    assert.notEqual(exec.result.is_error, true);
    const forModel = JSON.parse(String(exec.result.content));
    assert.equal(forModel.offline, true);
    // The range uses the indexed price; products without one are left out.
    assert.deepEqual(forModel.products.map((p: { code: string }) => p.code), ["1382080"]);
    assert.equal(forModel.products[0].name, "Product 1382080");
    assert.match(forModel.note, /index built on 2026-11-27/);
    assert.match(forModel.note, /last known price as of 2026-11-27 and say the current price may differ/);
    assert.equal(forModel.products[0].last_known_price, "$180.00");
    assert.equal(forModel.products[0].price_as_of, "2026-11-27");
    assert.ok(!("price" in forModel.products[0]) && !("stock" in forModel.products[0]));
    // The guard must accept the last known price if the model quotes it.
    assert.deepEqual(exec.output?.prices, [180]);
    assert.deepEqual(exec.output?.ui, {
      type: "product_list",
      title: "slr (last known prices, 2026-11-27)",
      slot: "search",
      products: [{ code: "1382080", name: "Product 1382080", price: "$180.00 (as of 2026-11-27)" }],
    });
  });

  it("points other tools to the index when Commerce is unreachable", async () => {
    const { index } = fakeIndex([]);
    const down = new OccClient(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" }));
    const registry = new ToolRegistry([...createTools(testConfig(occ)), semanticSearchTool(index)]);
    const exec = await registry.execute({ id: "call_1", name: "search_products", input: { text: "camera" } }, { occ: down, req: {} });
    assert.equal(exec.result.is_error, true);
    assert.match(String(exec.result.content), /semantic_search still works from the saved product index/);
  });

  it("is only registered when CHROMA_URL is configured", () => {
    const names = (cfg: Parameters<typeof createTools>[0]) => createTools(cfg).map((t) => t.name);
    assert.ok(!names(testConfig(occ)).includes("semantic_search"));
    assert.ok(names(testConfig(occ, { chromaUrl: "http://localhost:8000" })).includes("semantic_search"));
  });
});

describe("semantic_search categories", () => {
  it("names the store's categories and ranks the requested kind first", async () => {
    // Both codes exist in the mock catalog; the closer one is a tape, the other a camcorder.
    const tape = { ...hit("2934297", 0.2), categories: ["Blank Video Tapes"] };
    const cam = { ...hit("1934793", 0.4), categories: ["Hand-held Camcorders"] };
    const index: CatalogSearch = { async query() { return [tape, cam]; } };
    const tool = semanticSearchTool(index, ["Blank Video Tapes", "Hand-held Camcorders"]);
    const definition = JSON.stringify(new ToolRegistry([tool]).definitions);
    assert.match(definition, /any of: Blank Video Tapes; Hand-held Camcorders/);

    const order = async (input: unknown) => {
      const exec = await new ToolRegistry([tool]).execute({ id: "c", name: "semantic_search", input }, { occ: client, req: {} });
      return JSON.parse(String(exec.result.content)).products.map((p: { code: string }) => p.code);
    };
    assert.deepEqual(await order({ query: "film football games" }), ["2934297", "1934793"]);
    assert.deepEqual(await order({ query: "film football games", categories: ["Hand-held Camcorders"] }), ["1934793", "2934297"]);
  });
});
