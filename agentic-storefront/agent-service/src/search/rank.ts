// Product ranking for semantic search (shared by semantic_search and the relevance A/B, so the test
// measures what ships). The index scores text chunks; on its own that lets an accessory or consumable
// whose text mentions a product type ("tape for your camcorder") outrank the product itself for a
// request like "something to film my kids' football games". The agent's model knows what kind of
// product is wanted, so it can name the store's own categories for the request ("Hand-held
// Camcorders"); products in those categories rank first, by similarity, and the rest follow, so a
// wrong guess never hides a good match. (Matching category names by embedding similarity was tried
// and dropped: the small local model can't tell "Webcams", "Camera Kits" and "Digital Compacts" apart.)
import type { IndexHit } from "./catalog-index.ts";

export interface RankedProduct {
  code: string;
  /** Cosine distance of the product's closest chunk. */
  distance: number;
  /** In one of the categories the request asked for. */
  inCategory: boolean;
  matches: IndexHit[];
}

const norm = (s: string) => s.trim().toLowerCase();

/** Groups chunk hits into products and ranks them, best first. */
export function rankProducts(hits: IndexHit[], limit: number, categories: string[] = []): RankedProduct[] {
  const wanted = new Set(categories.map(norm).filter(Boolean));
  const byCode = new Map<string, RankedProduct>();
  for (const h of hits) {
    const p = byCode.get(h.code) ?? { code: h.code, distance: h.distance, inCategory: false, matches: [] };
    p.distance = Math.min(p.distance, h.distance);
    p.inCategory ||= h.categories.some((c) => wanted.has(norm(c)));
    p.matches.push(h);
    byCode.set(h.code, p);
  }
  return [...byCode.values()]
    .sort((a, b) => Number(b.inCategory) - Number(a.inCategory) || a.distance - b.distance)
    .slice(0, limit);
}

/** The store's product categories in the index (not brands): what the agent may ask for. */
export function productCategories(hits: Pick<IndexHit, "categories" | "brand">[]): string[] {
  const brands = new Set(hits.map((h) => norm(h.brand)).filter(Boolean));
  const names = new Set<string>();
  // Technical categories (configurator and engraving ones: "chargers", "engraving_powershot",
  // "CPQ Configurable Category") aren't kinds of product a shopper asks for.
  const technical = (c: string) => c.includes("_") || /configurable/i.test(c) || c[0] !== c[0]!.toUpperCase();
  for (const h of hits) for (const c of h.categories) if (c && !brands.has(norm(c)) && !technical(c)) names.add(c);
  return [...names].sort((a, b) => a.localeCompare(b));
}
