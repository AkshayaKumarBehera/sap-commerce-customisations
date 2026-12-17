import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IndexHit } from "../src/search/catalog-index.ts";
import { productCategories, rankProducts } from "../src/search/rank.ts";

const hit = (code: string, distance: number, categories: string[], brand = "Sony"): IndexHit => ({
  code, distance, categories, brand, kind: "description", text: "", name: code, indexedPrice: 1,
});

describe("semantic ranking", () => {
  // "something to film my kids' football games": tapes mention camcorders, so they're closest by text.
  const hits = [
    hit("tape-1", 0.54, ["Blank Video Tapes", "Sony"]),
    hit("tape-2", 0.56, ["Blank Video Tapes", "Sony"]),
    hit("cam-1", 0.61, ["Hand-held Camcorders", "Sony"]),
    hit("tape-1", 0.6, ["Blank Video Tapes", "Sony"]),
    hit("cam-2", 0.63, ["Hand-held Camcorders", "Sony"]),
    hit("compact", 0.62, ["Digital Compacts", "Kodak"], "Kodak"),
  ];

  it("ranks by the closest chunk per product without categories (as before)", () => {
    assert.deepEqual(rankProducts(hits, 5).map((p) => p.code), ["tape-1", "tape-2", "cam-1", "compact", "cam-2"]);
  });

  it("puts the requested kind of product first, then the rest by similarity", () => {
    const ranked = rankProducts(hits, 5, ["Hand-held Camcorders"]);
    assert.deepEqual(ranked.map((p) => p.code), ["cam-1", "cam-2", "tape-1", "tape-2", "compact"]);
    assert.deepEqual(ranked.map((p) => p.inCategory), [true, true, false, false, false]);
    assert.equal(ranked.find((p) => p.code === "tape-1")!.matches.length, 2, "a product's chunks stay together");
  });

  it("matches category names regardless of case and ignores unknown ones", () => {
    assert.deepEqual(rankProducts(hits, 2, ["hand-held camcorders", "Spaceships"]).map((p) => p.code), ["cam-1", "cam-2"]);
    assert.deepEqual(rankProducts(hits, 2, ["Spaceships"]).map((p) => p.code), ["tape-1", "tape-2"]);
  });

  it("lists the store's product categories without brands", () => {
    assert.deepEqual(productCategories(hits), ["Blank Video Tapes", "Digital Compacts", "Hand-held Camcorders"]);
    const technical = [hit("x", 0.1, ["chargers", "engraving_powershot", "CPQ Configurable Category", "Tripods"])];
    assert.deepEqual(productCategories(technical), ["Tripods"]);
  });
});
