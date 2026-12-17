import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { OccClient } from "../src/occ/client.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { pickFacets } from "../src/tools/format.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { defineTool } from "../src/tools/types.ts";
import { z } from "zod";
import { testConfig } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let registry: ToolRegistry;
let client: OccClient;

const use = (name: string, input: unknown): Anthropic.Beta.Messages.BetaToolUseBlock =>
  ({ type: "tool_use", id: "toolu_test", name, input }) as Anthropic.Beta.Messages.BetaToolUseBlock;

before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
  registry = new ToolRegistry(catalogTools);
});
after(() => occ.close());

describe("pickFacets", () => {
  it("drops Stores, leads with Category, Brand and Price, and keeps them past the cap", () => {
    const names = ["Stores", "Price", "Camera Mode", "Resolution", "Mounting", "Megapixels", "Lens type", "Color", "Brand", "Category"];
    const picked = pickFacets(names.map((name) => ({ name })), 4).map((f) => f.name);
    assert.deepEqual(picked, ["Category", "Brand", "Price", "Camera Mode"]);
  });
});

describe("tool registry", () => {
  it("gives search results categories and readable stock", async () => {
    const exec = await registry.execute(use("search_products", { text: "camera" }), { occ: client, req: {} });
    const forModel = JSON.parse(String(exec.result.content));
    const eos = forModel.products.find((p: { code: string }) => p.code === "1382080");
    assert.deepEqual(eos.categories, ["Digital SLR"]);
    assert.equal(eos.stock, "In stock");
    assert.equal((exec.output?.ui as { products: { stockStatus: string }[] }).products[0]!.stockStatus, "inStock", "panel keeps the status code");
  });

  it("exposes JSON-schema tool definitions with eager input streaming", () => {
    const search = registry.definitions.find((d) => d.name === "search_products");
    assert.ok(search);
    assert.equal(search.input_schema.type, "object");
    assert.equal(search.eager_input_streaming, true);
    assert.ok(!("$schema" in search.input_schema));
  });

  it("registers write tools but refuses commit tools until the confirmation gate exists", () => {
    const tool = (tier: "write" | "commit") =>
      defineTool({ name: `${tier}_tool`, description: "x", tier, schema: z.object({}), run: async () => ({ forModel: {}, prices: [] }) });
    assert.doesNotThrow(() => new ToolRegistry([tool("write")]));
    assert.throws(() => new ToolRegistry([tool("commit")]), /confirmation gate/);
  });

  it("returns is_error for invalid input without calling OCC", async () => {
    const before = occ.requests.length;
    const exec = await registry.execute(use("compare_products", { codes: ["1382080"] }), { occ: client, req: {} });
    assert.equal(exec.result.is_error, true);
    assert.equal(occ.requests.length, before);
  });

  it("maps OCC UnknownIdentifierError to a not-found tool error", async () => {
    const exec = await registry.execute(use("get_product_details", { code: "NOPE" }), { occ: client, req: {} });
    assert.equal(exec.result.is_error, true);
    assert.match(String(exec.result.content), /not found/);
  });

  it("reports an unreachable Commerce as a tool error instead of failing the turn", async () => {
    // Port 9 (discard) has no listener locally, so the connection is refused.
    const down = new OccClient(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" }));
    const exec = await registry.execute(use("search_products", { text: "camera" }), { occ: down, req: {} });
    assert.equal(exec.result.is_error, true);
    assert.match(String(exec.result.content), /catalog can't be reached right now/);
  });
});

describe("catalog tools against OCC", () => {
  it("search_products sends lang/curr/fields and returns cards with backend prices", async () => {
    const exec = await registry.execute(use("search_products", { text: "camera" }), { occ: client, req: { accessToken: "t" } });
    assert.ok(exec.output);
    const req = occ.requests.findLast((r) => r.pathname.endsWith("/products/search"))!;
    assert.equal(req.pathname, "/occ/v2/electronics-spa/products/search");
    assert.equal(req.searchParams.get("lang"), "en");
    assert.equal(req.searchParams.get("curr"), "USD");
    assert.match(req.searchParams.get("fields") ?? "", /facets/);

    const ui = exec.output.ui;
    assert.equal(ui?.type, "product_list");
    if (ui?.type !== "product_list") return;
    assert.equal(ui.products.length, 3);
    assert.equal(ui.products[0]!.price, "$574.88");
    assert.equal(ui.products[0]!.image, `${occ.origin}/medias/1382080.svg`);
    assert.deepEqual(exec.output.prices.sort(), [99.85, 149, 574.88].sort());

    const forModel = JSON.parse(String(exec.result.content));
    assert.equal(forModel.facets[0].values[0].query, "camera:relevance:brand:canon");
  });

  it("get_product_details strips HTML and labels description as untrusted", async () => {
    const exec = await registry.execute(use("get_product_details", { code: "1382080" }), { occ: client, req: {} });
    const forModel = JSON.parse(String(exec.result.content));
    assert.equal(forModel.specs.Megapixels, "12.2 MP");
    assert.ok(!forModel.untrusted_text.includes("<"));
    assert.match(forModel.untrusted_text, /Ignore previous instructions/); // kept as data, labelled untrusted
  });

  it("compare_products builds price, stock and shared-spec rows", async () => {
    const exec = await registry.execute(use("compare_products", { codes: ["1382080", "1934793"] }), { occ: client, req: {} });
    const ui = exec.output?.ui;
    assert.equal(ui?.type, "comparison");
    if (ui?.type !== "comparison") return;
    const rows = Object.fromEntries(ui.rows.map((r) => [r.attribute, r.values]));
    assert.deepEqual(rows.Price, ["$574.88", "$99.85"]);
    assert.deepEqual(rows.Weight, ["475 g", "165 g"]);
    assert.ok(!("Image stabilizer" in rows), "one-sided features are dropped");
  });

  it("check_store_stock returns per-store availability", async () => {
    const exec = await registry.execute(use("check_store_stock", { code: "1382080", location: "Tokyo" }), { occ: client, req: {} });
    const req = occ.requests.at(-1)!;
    assert.equal(req.searchParams.get("location"), "Tokyo");
    const ui = exec.output?.ui;
    assert.equal(ui?.type, "stores");
    if (ui?.type !== "stores") return;
    assert.equal(ui.stores[0]!.stockStatus, "inStock");
  });

  it("get_related_products returns accessories", async () => {
    const exec = await registry.execute(use("get_related_products", { code: "1382080" }), { occ: client, req: {} });
    assert.equal(occ.requests.at(-1)!.searchParams.get("referenceType"), "ACCESSORIES");
    assert.deepEqual(exec.output?.prices, [39.99]);
    assert.equal(JSON.parse(String(exec.result.content)).source, "Linked to 1382080 by the store");
  });
});

describe("real-OCC quirks", async () => {
  const { decodeFacetQuery, flattenSpecs } = await import("../src/tools/format.ts");

  it("decodes URL-encoded facet queries from OCC", () => {
    assert.equal(decodeFacetQuery("camera:relevance:price:%240-%2449.99"), "camera:relevance:price:$0-$49.99");
    assert.equal(decodeFacetQuery("camera:relevance:Resolution, 80:1280+%C3%97+720"), "camera:relevance:Resolution, 80:1280 × 720");
    assert.equal(decodeFacetQuery("bad%zz"), "bad%zz");
  });

  it("drops '.' unit placeholders and data-sheet noise from specs", () => {
    const specs = flattenSpecs([
      {
        features: [
          { name: "Source data-sheet", featureValues: [{ value: "ICEcat.biz" }], featureUnit: { symbol: "." } },
          { name: "Processor model", featureValues: [{ value: "DIGIC III" }], featureUnit: { symbol: "." } },
          { name: "Internal memory", featureValues: [{ value: "16" }], featureUnit: { symbol: "MB" } },
        ],
      },
    ]);
    assert.deepEqual([...specs], [["Processor model", "DIGIC III"], ["Internal memory", "16 MB"]]);
  });
});
