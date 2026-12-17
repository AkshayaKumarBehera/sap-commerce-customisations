import { z } from "zod";
import { OccUnavailableError, type OccClient } from "../occ/client.ts";
import type { Product } from "../occ/types.ts";
import type { CatalogSearch, IndexHit } from "../search/catalog-index.ts";
import { rankProducts, type RankedProduct } from "../search/rank.ts";
import { LIST_FIELDS } from "./catalog.ts";
import { flattenSpecs, pricesOf, toCard, toModelLine, untrusted } from "./format.ts";
import { defineTool, type AgentTool } from "./types.ts";

// Chunks per product (description, specs, reviews) mean we fetch more hits
// than products wanted, then keep the best few products.
const HITS_PER_PRODUCT = 4;
// The indexed price can be stale, so filter the index loosely and apply the
// shopper's exact range to the live OCC price.
const PRICE_SLACK = 0.15;
// Specs per product in the result: enough to compare size, weight, battery,
// zoom and video without a get_product_details call for every pick. The
// catalog lists those after many minor features, so they go first.
const SPECS_PER_PRODUCT = 24;
const KEY_SPEC = /weight|dimension|width|height|depth|batter|zoom|video|megapixel|resolution|display|screen|stabili[sz]|capacity|power/i;

type Candidate = RankedProduct;

/**
 * Commerce is unreachable: describe the matches from the index alone. Names,
 * brands, categories, descriptions and specs rarely change. Stock does, so none
 * is given. Price is the one recorded when the index was built, shown only as
 * a dated "last known" price; a price range is applied to it too.
 */
async function offlineResult(
  index: CatalogSearch,
  occ: OccClient,
  candidates: Candidate[],
  input: { query: string; minPrice?: number; maxPrice?: number },
) {
  const ranged = input.minPrice !== undefined || input.maxPrice !== undefined;
  const kept = candidates.filter(({ matches: [m] }) => {
    if (!ranged) return true;
    const v = m!.indexedPrice;
    return v >= 0 && (input.minPrice === undefined || v >= input.minPrice) && (input.maxPrice === undefined || v <= input.maxPrice);
  });
  const asOf = (await index.builtAt?.().catch(() => undefined))?.slice(0, 10);
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency: occ.currency });
  const lastKnown = (m: IndexHit) => (m.indexedPrice >= 0 ? money.format(m.indexedPrice) : undefined);
  return {
    forModel: {
      offline: true,
      note:
        `The store's live catalog can't be reached, so these come from the saved product index${asOf ? ` built on ${asOf}` : ""}. ` +
        "Describe them from this data only. last_known_price is the price when the index was built: if you mention it, call it the last known price" +
        (asOf ? ` as of ${asOf}` : "") +
        " and say the current price may differ. Don't state stock or store availability: say those can't be checked right now and suggest trying again shortly.",
      products: kept.map(({ code, matches }) => ({
        code,
        name: matches[0]!.name,
        brand: matches[0]!.brand || undefined,
        categories: matches[0]!.categories,
        last_known_price: lastKnown(matches[0]!),
        price_as_of: lastKnown(matches[0]!) ? asOf : undefined,
        matched: matches.slice(0, 2).map((m) => ({ from: m.kind, untrusted_text: untrusted(m.text, 300) })),
      })),
    },
    ui: kept.length
      ? {
          type: "product_list" as const,
          title: `${untrusted(input.query, 60)} (last known prices${asOf ? `, ${asOf}` : ""})`,
          slot: "search",
          products: kept.map(({ code, matches }) => {
            const price = lastKnown(matches[0]!);
            return { code, name: matches[0]!.name, ...(price ? { price: asOf ? `${price} (as of ${asOf})` : `${price} (last known)` } : {}) };
          }),
        }
      : undefined,
    // Amounts the model may quote, so the price guard doesn't flag them.
    prices: kept.flatMap(({ matches: [m] }) => (m!.indexedPrice >= 0 ? [m!.indexedPrice] : [])),
  };
}

const inRange = (p: Product, min?: number, max?: number) => {
  const v = p.price?.value;
  if (typeof v !== "number") return min === undefined && max === undefined;
  return (min === undefined || v >= min) && (max === undefined || v <= max);
};

/** Live catalog specs, compact; undefined when the product has none. */
function specsOf(p: Product): Record<string, string> | undefined {
  const all = [...flattenSpecs(p.classifications)];
  const specs = [...all.filter(([k]) => KEY_SPEC.test(k)), ...all.filter(([k]) => !KEY_SPEC.test(k))].slice(0, SPECS_PER_PRODUCT);
  return specs.length ? Object.fromEntries(specs) : undefined;
}

/** Meaning-based catalog search over the Chroma index; price and stock always come live from OCC. */
export function semanticSearchTool(index: CatalogSearch, storeCategories: string[] = []): AgentTool {
  return defineTool({
    name: "semantic_search",
    description:
      "Find products by meaning rather than exact words: what the shopper wants to do, who it's for, or qualities " +
      "(e.g. 'easy camera for a beginner', 'film my kid's football games', 'reviewers say good in low light'). " +
      "Searches product descriptions, specifications and shopper reviews. Optional price range in the store currency. " +
      "Returns the best-matching products with live price, stock and key specifications, and the passages that matched. " +
      "If the live catalog is down, it still returns matches from the saved index, with a dated last known price and no stock. " +
      "For brand, model or category names, search_products is better.",
    tier: "read",
    schema: z.object({
      query: z.string().min(2).max(300).describe("The shopper's need in plain words"),
      minPrice: z.number().min(0).optional(),
      maxPrice: z.number().min(0).optional(),
      limit: z.number().int().min(1).max(8).optional(),
      categories: z
        .array(z.string().min(1).max(80))
        .max(5)
        .optional()
        .describe(
          "The kind of product the shopper wants, as the store's own categories" +
            (storeCategories.length ? ` (any of: ${storeCategories.join("; ")})` : "") +
            ". Products in them rank first; leave out when the request could be any kind of product.",
        ),
    }),
    async run(input, { occ, req }) {
      const limit = input.limit ?? 5;
      let hits: IndexHit[];
      try {
        hits = await index.query(
          input.query,
          {
            minPrice: input.minPrice === undefined ? undefined : input.minPrice * (1 - PRICE_SLACK),
            maxPrice: input.maxPrice === undefined ? undefined : input.maxPrice * (1 + PRICE_SLACK),
          },
          // A wider pool than shown, so ranking by category match has products to choose from.
          limit * HITS_PER_PRODUCT * 2,
        );
      } catch (err) {
        // The index is an extra; without it the agent still has search_products.
        console.warn(`[semantic_search] index unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return { forModel: { error: "Semantic search is unavailable right now. Use search_products instead." }, prices: [] };
      }
      const candidates = rankProducts(hits, limit, input.categories);

      // Live data for each candidate. A product removed since indexing just drops out.
      let live: (Product | undefined)[];
      try {
        live = await Promise.all(
          candidates.map((c) =>
            occ.get<Product>(`/products/${encodeURIComponent(c.code)}`, { fields: `${LIST_FIELDS},categories(code,name),classifications(FULL)` }, req).catch((err: unknown) => {
              if (err instanceof OccUnavailableError) throw err;
              return undefined;
            }),
          ),
        );
      } catch (err) {
        if (!(err instanceof OccUnavailableError)) throw err;
        console.warn(`[semantic_search] ${err.message}; answering from the index`);
        return offlineResult(index, occ, candidates, input);
      }
      const kept = candidates.flatMap((c, i) => {
        const p = live[i];
        return p && inRange(p, input.minPrice, input.maxPrice) ? [{ c, p }] : [];
      });
      const outOfRange = live.filter((p) => p && !inRange(p, input.minPrice, input.maxPrice)).length;

      const products = kept.map(({ p }) => p);
      return {
        forModel: {
          products: kept.map(({ c, p }) => ({
            ...toModelLine(p),
            categories: (p.categories ?? []).flatMap((cat) => cat.name ?? cat.code ?? []),
            specs: specsOf(p),
            matched: c.matches.slice(0, 2).map((m) => ({ from: m.kind, untrusted_text: untrusted(m.text, 300) })),
          })),
          note:
            [
              products.length ? undefined : "No close matches. Try search_products or different words.",
              outOfRange ? `${outOfRange} match(es) left out because their current price is outside the range.` : undefined,
            ]
              .filter(Boolean)
              .join(" ") || undefined,
        },
        ui: products.length
          ? { type: "product_list", title: untrusted(input.query, 80), slot: "search", products: products.map((p) => toCard(occ, p)) }
          : undefined,
        prices: pricesOf(products),
      };
    },
  });
}
