import type { OccClient } from "../occ/client.ts";
import type { Classification, Facet, Product } from "../occ/types.ts";
import type { ProductCard } from "./types.ts";

/**
 * Catalog copy and reviews are merchant/shopper authored. They reach the model
 * as plain text, length-capped, and inside an `untrusted_text` field so the
 * system prompt can tell the model to treat them as data only.
 */
export function untrusted(html: string | undefined, max: number): string | undefined {
  if (!html) return undefined;
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function plainName(name: string | undefined, code: string): string {
  return untrusted(name, 200) ?? code;
}

export function primaryImage(occ: OccClient, p: Product): string | undefined {
  const imgs = p.images ?? [];
  const pick =
    imgs.find((i) => i.imageType === "PRIMARY" && i.format === "product") ??
    imgs.find((i) => i.imageType === "PRIMARY" && i.format === "thumbnail") ??
    imgs.find((i) => i.imageType === "PRIMARY") ??
    imgs[0];
  return occ.mediaUrl(pick?.url);
}

export function toCard(occ: OccClient, p: Product): ProductCard {
  return {
    code: p.code,
    name: plainName(p.name, p.code),
    price: p.price?.formattedValue,
    image: primaryImage(occ, p),
    stockStatus: p.stock?.stockLevelStatus,
    rating: p.averageRating,
    reviews: p.numberOfReviews,
  };
}

const STOCK_LABELS: Record<string, string> = { inStock: "In stock", lowStock: "Low stock", outOfStock: "Out of stock" };

/** Readable stock status; OCC returns codes like "inStock". */
export function stockLabel(status: string | undefined): string | undefined {
  return status && (STOCK_LABELS[status] ?? status);
}

/** Compact product line for the model: identifiers, backend price, stock. */
export function toModelLine(p: Product) {
  return {
    code: p.code,
    name: plainName(p.name, p.code),
    price: p.price?.formattedValue,
    stock: stockLabel(p.stock?.stockLevelStatus),
    rating: p.averageRating === undefined ? undefined : Math.round(p.averageRating * 10) / 10,
    reviews: p.numberOfReviews,
    untrusted_text: untrusted(p.summary, 200),
  };
}

export function pricesOf(products: (Product | undefined)[]): number[] {
  return products.flatMap((p) => (typeof p?.price?.value === "number" ? [p.price.value] : []));
}

/**
 * OCC facet queries come URL-encoded ("price:%240-%2449.99", "+" for spaces).
 * Decode them so the model sees readable filters and the OCC client's own
 * encoding doesn't double-encode them (which returns zero results).
 */
export function decodeFacetQuery(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

const FACET_PRIORITY = ["Category", "Brand", "Price"];

/**
 * Facets the model sees, capped to keep results small. OCC's order puts Stores
 * and spec filters first, which on broad searches pushes Brand and Category
 * past the cap and forces extra searches to reach them.
 */
export function pickFacets(facets: Facet[] | undefined, max = 8): Facet[] {
  const rank = (f: Facet) => {
    const i = FACET_PRIORITY.indexOf(f.name ?? "");
    return i === -1 ? FACET_PRIORITY.length : i;
  };
  return (facets ?? [])
    .filter((f) => f.name !== "Stores")
    .toSorted((a, b) => rank(a) - rank(b))
    .slice(0, max);
}

// Sample-data artefacts that aren't product specs.
const IGNORED_FEATURES = new Set(["Source data-sheet"]);

/** Flatten classification features to name → "value unit". */
export function flattenSpecs(classifications: Classification[] | undefined): Map<string, string> {
  const specs = new Map<string, string>();
  for (const c of classifications ?? []) {
    for (const f of c.features ?? []) {
      if (!f.name || specs.has(f.name) || IGNORED_FEATURES.has(f.name)) continue;
      const values = (f.featureValues ?? []).map((v) => v.value).filter(Boolean);
      if (values.length === 0) continue;
      // Classification units use "." as the placeholder for "no unit".
      const symbol = f.featureUnit?.symbol?.trim();
      const joined = values.join(", ");
      // Some values already carry their unit ("130338 pixels").
      const unit = symbol && symbol !== "." && !joined.endsWith(symbol) ? ` ${symbol}` : "";
      specs.set(f.name, `${joined}${unit}`);
    }
  }
  return specs;
}
