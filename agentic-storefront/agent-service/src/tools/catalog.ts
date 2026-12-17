import { z } from "zod";
import { extractAmounts } from "../agent/guard.ts";
import type {
  Product,
  ProductReferenceList,
  ProductSearchPage,
  ReviewList,
  Store,
  StoreFinderSearchPage,
} from "../occ/types.ts";
import { decodeFacetQuery, flattenSpecs, pickFacets, plainName, pricesOf, stockLabel, toCard, toModelLine, untrusted } from "./format.ts";
import { defineTool, type AgentTool, type ToolContext } from "./types.ts";

// OCC `fields` projections: only what the model or panel uses, which keeps
// tool results small (the design's "context hygiene" rule).
export const LIST_FIELDS = "code,name,summary,price(FULL),images(DEFAULT),stock(FULL),averageRating,numberOfReviews";
const SEARCH_FIELDS = `products(${LIST_FIELDS}),facets(name,values(name,count,query(query(value)))),pagination(DEFAULT),sorts(DEFAULT),freeTextSearch`;
export const DETAIL_FIELDS = `${LIST_FIELDS},description,manufacturer,categories(code,name),classifications(FULL)`;


/**
 * OCC search results carry no categories, and free-text matches include things
 * like blank tapes for "camera". Look them up so the model can tell product
 * types apart. A failed lookup only loses the extra context.
 */
async function categoriesOf(products: Product[], { occ, req }: ToolContext): Promise<(string[] | undefined)[]> {
  return Promise.all(
    products.map(async (p) => {
      try {
        const detail = await occ.get<Product>(`/products/${encodeURIComponent(p.code)}`, { fields: "categories(code,name)" }, req);
        return (detail.categories ?? []).flatMap((c) => c.name ?? c.code ?? []);
      } catch (err) {
        console.warn(`[search] no categories for ${p.code}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    }),
  );
}
const SORTS = ["relevance", "topRated", "name-asc", "name-desc", "price-asc", "price-desc"] as const;
const productCode = z.string().min(1).max(64).regex(/^[\w.-]+$/, "product code");

const searchProducts = defineTool({
  name: "search_products",
  description:
    "Search the store catalog (Solr via OCC). Pass free text in `text` for a new search. To narrow results, " +
    "pass a facet `query` value exactly as returned in a previous result's facets[].values[].query. " +
    "Returns products with backend prices, stock and categories, plus available facets (brand, price range, category, features).",
  tier: "read",
  schema: z.object({
    text: z.string().max(200).optional().describe("Free-text search, e.g. 'mirrorless camera'"),
    query: z.string().max(500).optional().describe("Facet query string from a previous result; overrides text"),
    sort: z.enum(SORTS).optional(),
    page: z.number().int().min(0).max(50).optional(),
    pageSize: z.number().int().min(1).max(12).optional(),
  }),
  async run(input, ctx) {
    const { occ, req } = ctx;
    const page = await occ.get<ProductSearchPage>(
      "/products/search",
      {
        query: input.query ?? input.text ?? "",
        sort: input.sort,
        currentPage: input.page ?? 0,
        pageSize: input.pageSize ?? 6,
        fields: SEARCH_FIELDS,
      },
      req,
    );
    const products = page.products ?? [];
    const categories = await categoriesOf(products, ctx);
    return {
      forModel: {
        totalResults: page.pagination?.totalResults ?? products.length,
        page: page.pagination?.currentPage ?? 0,
        totalPages: page.pagination?.totalPages ?? 1,
        products: products.map((p, i) => ({ ...toModelLine(p), categories: categories[i] })),
        facets: pickFacets(page.facets).map((f) => ({
          name: f.name,
          values: (f.values ?? []).slice(0, 8).map((v) => ({ name: v.name, count: v.count, query: decodeFacetQuery(v.query?.query?.value) })),
        })),
      },
      ui: products.length
        ? {
            type: "product_list",
            title: untrusted(page.freeTextSearch, 80) || input.text,
            slot: "search",
            products: products.map((p) => toCard(occ, p)),
          }
        : undefined,
      // Price-range facet labels ("$50-$199.99") are OCC data the model may quote too.
      prices: [...pricesOf(products), ...(page.facets ?? []).flatMap((f) => (f.values ?? []).flatMap((v) => extractAmounts(v.name ?? "")))],
    };
  },
});

const getProductDetails = defineTool({
  name: "get_product_details",
  description:
    "Get one product's full details: price, stock, rating, manufacturer, categories, technical specifications " +
    "(classification features) and description. Use before answering spec questions.",
  tier: "read",
  schema: z.object({ code: productCode }),
  async run({ code }, { occ, req }) {
    const p = await occ.get<Product>(`/products/${encodeURIComponent(code)}`, { fields: DETAIL_FIELDS }, req);
    const specs = [...flattenSpecs(p.classifications)].slice(0, 40).map(([name, value]) => ({ name, value }));
    return {
      forModel: {
        ...toModelLine(p),
        manufacturer: p.manufacturer,
        categories: (p.categories ?? []).map((c) => c.name ?? c.code),
        specs: Object.fromEntries(specs.map((s) => [s.name, s.value])),
        untrusted_text: untrusted(p.description ?? p.summary, 1200),
      },
      ui: { type: "product_detail", product: toCard(occ, p), specs: specs.slice(0, 12) },
      prices: pricesOf([p]),
    };
  },
});

const compareProducts = defineTool({
  name: "compare_products",
  description:
    "Compare 2–4 products side by side on price, stock, rating and shared technical specifications. " +
    "Shows a comparison table to the shopper.",
  tier: "read",
  schema: z.object({ codes: z.array(productCode).min(2).max(4) }),
  async run({ codes }, { occ, req }) {
    const products = await Promise.all(
      codes.map((c) => occ.get<Product>(`/products/${encodeURIComponent(c)}`, { fields: DETAIL_FIELDS }, req)),
    );
    const specs = products.map((p) => flattenSpecs(p.classifications));
    // Rank attributes by how many of the compared products have them, so the
    // table leads with comparable rows rather than one-off features.
    const counts = new Map<string, number>();
    for (const s of specs) for (const k of s.keys()) counts.set(k, (counts.get(k) ?? 0) + 1);
    const attributes = [...counts]
      .filter(([, n]) => n >= Math.min(2, products.length))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([k]) => k);
    const rows = [
      { attribute: "Price", values: products.map((p) => p.price?.formattedValue ?? "—") },
      { attribute: "Availability", values: products.map((p) => stockLabel(p.stock?.stockLevelStatus) ?? "—") },
      { attribute: "Rating", values: products.map((p) => (p.averageRating ? p.averageRating.toFixed(1) : "—")) },
      ...attributes.map((a) => ({ attribute: a, values: specs.map((s) => s.get(a) ?? "—") })),
    ];
    return {
      forModel: { products: products.map((p) => ({ code: p.code, name: plainName(p.name, p.code) })), rows },
      // The panel is narrow: show the leading rows; the model still sees them all.
      ui: { type: "comparison", products: products.map((p) => toCard(occ, p)), rows: rows.slice(0, 10) },
      prices: pricesOf(products),
    };
  },
});

const getRelatedProducts = defineTool({
  name: "get_related_products",
  description:
    "Get merchandiser-defined product references: compatible accessories, similar products, cross-sells or up-sells. " +
    "Use for 'what goes with this' or 'something similar but cheaper' questions.",
  tier: "read",
  schema: z.object({
    code: productCode,
    referenceType: z.enum(["ACCESSORIES", "SIMILAR", "CROSSELLING", "UPSELLING", "OTHERS"]).optional(),
  }),
  async run({ code, referenceType }, { occ, req }) {
    const list = await occ.get<ProductReferenceList>(
      `/products/${encodeURIComponent(code)}/references`,
      { referenceType: referenceType ?? "ACCESSORIES", pageSize: 8, fields: `references(referenceType,target(${LIST_FIELDS}))` },
      req,
    );
    const targets = (list.references ?? []).flatMap((r) => (r.target ? [r.target] : []));
    return {
      forModel: {
        referenceType: referenceType ?? "ACCESSORIES",
        // Merchandiser links are the store's own answer; search finds are not.
        source: `Linked to ${code} by the store`,
        products: targets.map(toModelLine),
      },
      ui: targets.length
        ? { type: "product_list", title: (referenceType ?? "ACCESSORIES").toLowerCase(), products: targets.map((p) => toCard(occ, p)) }
        : undefined,
      prices: pricesOf(targets),
    };
  },
});

const getReviews = defineTool({
  name: "get_reviews",
  description: "Read recent shopper reviews for a product (rating, headline, comment). Review text is shopper-written.",
  tier: "read",
  schema: z.object({ code: productCode, maxCount: z.number().int().min(1).max(10).optional() }),
  async run({ code, maxCount }, { occ, req }) {
    const list = await occ.get<ReviewList>(
      `/products/${encodeURIComponent(code)}/reviews`,
      { maxCount: maxCount ?? 5, fields: "DEFAULT" },
      req,
    );
    return {
      forModel: {
        reviews: (list.reviews ?? []).map((r) => ({
          rating: r.rating,
          date: r.date,
          untrusted_text: untrusted(`${r.headline ?? ""}. ${r.comment ?? ""}`, 400),
        })),
      },
      prices: [],
    };
  },
});

const location = {
  location: z.string().max(120).optional().describe("Town, district or address in plain text"),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
};

const STORE_PAGE = 100;
const STORES_SHOWN = 5;

/**
 * The store finder ranks by geocoded distance, which is only meaningful when
 * stores have coordinates and a geocoding key is configured (`googleApiKey`).
 * Without that, every store comes back at the same distance. So: prefer stores
 * whose name/address match the requested place, and drop distances that are
 * all identical rather than show misleading ones.
 */
function pickStores(stores: Store[], place: string | undefined): { stores: Store[]; distanceKnown: boolean; matchedPlace: boolean } {
  const distanceKnown = new Set(stores.map((s) => s.formattedDistance)).size > 1;
  const needle = place?.trim().toLowerCase();
  const matches = needle
    ? stores.filter((s) => `${s.displayName ?? s.name ?? ""} ${s.address?.formattedAddress ?? ""}`.toLowerCase().includes(needle))
    : [];
  const picked = matches.length ? matches : stores;
  return { stores: picked.slice(0, STORES_SHOWN), distanceKnown, matchedPlace: matches.length > 0 };
}

function storeNote(distanceKnown: boolean, matchedPlace: boolean, place: string | undefined): string | undefined {
  if (place && !matchedPlace && !distanceKnown) {
    return `No store name or address matches "${place}" and distances are unavailable, so these are not necessarily nearby.`;
  }
  return distanceKnown ? undefined : "Distances are unavailable for this store network.";
}

const findStores = defineTool({
  name: "find_stores",
  description: "Find physical stores for a place (town, district or coordinates). Returns name, address and distance when known.",
  tier: "read",
  schema: z.object(location),
  async run(input, { occ, req }) {
    const page = await occ.get<StoreFinderSearchPage>(
      "/stores",
      { query: input.location, latitude: input.latitude, longitude: input.longitude, pageSize: STORE_PAGE, fields: "FULL" },
      req,
    );
    const picked = pickStores(page.stores ?? [], input.location);
    const stores = picked.stores.map((s) => ({
      name: s.displayName ?? s.name ?? "",
      address: s.address?.formattedAddress,
      distance: picked.distanceKnown ? s.formattedDistance : undefined,
    }));
    return {
      forModel: { stores, note: storeNote(picked.distanceKnown, picked.matchedPlace, input.location) },
      ui: stores.length ? { type: "stores", stores } : undefined,
      prices: [],
    };
  },
});

const checkStoreStock = defineTool({
  name: "check_store_stock",
  description: "Check a product's pickup availability at stores for a place (town, district or coordinates).",
  tier: "read",
  schema: z.object({ code: productCode, ...location }),
  async run(input, { occ, req }) {
    const page = await occ.get<StoreFinderSearchPage>(
      `/products/${encodeURIComponent(input.code)}/stock`,
      { location: input.location, latitude: input.latitude, longitude: input.longitude, pageSize: STORE_PAGE, fields: "FULL" },
      req,
    );
    const picked = pickStores(page.stores ?? [], input.location);
    const stores = picked.stores.map((s) => ({
      name: s.displayName ?? s.name ?? "",
      address: s.address?.formattedAddress,
      distance: picked.distanceKnown ? s.formattedDistance : undefined,
      stockStatus: s.stockInfo?.stockLevelStatus,
      stockLevel: s.stockInfo?.stockLevel,
    }));
    return {
      forModel: { code: input.code, stores: stores.map((s) => ({ ...s, stockStatus: stockLabel(s.stockStatus) })), note: storeNote(picked.distanceKnown, picked.matchedPlace, input.location) },
      ui: stores.length ? { type: "stores", title: `Pickup availability for ${input.code}`, stores } : undefined,
      prices: [],
    };
  },
});

/** Phase 0 tool set: read-only catalog, reviews and store tools. */
export const catalogTools: AgentTool[] = [
  searchProducts,
  getProductDetails,
  compareProducts,
  getRelatedProducts,
  getReviews,
  findStores,
  checkStoreStock,
] as AgentTool[];
