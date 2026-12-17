// The answer when the model is unavailable: no LLM involved. The shopper's
// words go to the vector index (embedded locally, so this needs no model API),
// matches get live price and stock from Commerce when it's up, and a fixed
// template writes the reply. Without the index, Solr search via OCC is used.
// Every amount in the reply is copied from a tool result.
import type { OccRequestContext } from "../occ/client.ts";
import type { AgentEvent, AgentDeps } from "./loop.ts";

export interface PriceRange {
  minPrice?: number;
  maxPrice?: number;
}

const NUM = String.raw`\$?\s*(\d+(?:[.,]\d+)?)`;
// "price of $200", "around 200": a ±20% band, since nothing is exactly $200.
const AROUND = 0.2;

/** Pulls a price range out of plain shopper text; returns the rest as the search query. */
export function parsePriceRange(text: string): PriceRange & { query: string } {
  const n = (s: string) => Number(s.replace(",", "."));
  const rules: [RegExp, (a: string, b?: string) => PriceRange][] = [
    [new RegExp(String.raw`\bbetween\s+${NUM}\s+(?:and|to)\s+${NUM}`, "i"), (a, b) => ({ minPrice: n(a), maxPrice: n(b!) })],
    [new RegExp(String.raw`${NUM}\s*(?:-|–|to)\s*${NUM}`, "i"), (a, b) => ({ minPrice: n(a), maxPrice: n(b!) })],
    [new RegExp(String.raw`\b(?:under|below|less than|up to|at most|max(?:imum)?|cheaper than|within)\s+${NUM}`, "i"), (a) => ({ maxPrice: n(a) })],
    [new RegExp(String.raw`\b(?:over|above|more than|at least|min(?:imum)?)\s+${NUM}`, "i"), (a) => ({ minPrice: n(a) })],
    [
      new RegExp(String.raw`\b(?:(?:with\s+)?(?:a\s+)?price\s+(?:of|around|about)|around|about|approximately|for)\s+${NUM}|\$\s*(\d+(?:[.,]\d+)?)`, "i"),
      (a) => ({ minPrice: Math.round(n(a) * (1 - AROUND)), maxPrice: Math.round(n(a) * (1 + AROUND)) }),
    ],
  ];
  for (const [re, toRange] of rules) {
    const m = re.exec(text);
    if (!m) continue;
    const [a, b] = m.slice(1).filter((g) => g !== undefined);
    if (!a) continue;
    const query = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.replace(/\s+/g, " ").trim();
    return { ...toRange(a, b), query: query || text };
  }
  return { query: text.trim() };
}

/**
 * Requests about the cart, vouchers, saved carts, checkout, orders or the
 * account. Without the model these can't be carried out, and a catalog search
 * for the words ("saved carts" -> SD cards) would be wrong, so they get a plain
 * "not right now" instead.
 */
const CART_OR_ACCOUNT =
  /\b(?:my|the|your)\s+(?:cart|basket|bag)\b|\b(?:add|put|remove|delete|take|move)\b[^.?!]*\b(?:to|from|in|into|out of)\s+(?:my\s+|the\s+)?(?:cart|basket)\b|\bsaved?\s+carts?\b|\bsave\s+(?:my|the|this)\s+(?:cart|basket)\b|\brestore\b|\b(?:voucher|coupon|promo\s*code|discount\s+code)s?\b|\bcheck\s*out\b|\bcheckout\b|\b(?:my|an|the)\b[^.?!]{0,24}?\borders?\b|\border\s+(?:status|history|number)\b|\bwhere(?:'s| is)\s+my\b|\bplace\s+(?:an?|the|my)\s+order\b|\bmy\s+account\b|\b(?:return|refund|cancel)(?:s|ed|ing|lation)?\b|\b(?:support|customer\s+service|ticket|complaint|rma)\b|\btrack(?:ing)?\s+(?:my|the|an?|order|parcel|package|number)\b|\b(?:parcel|package|delivery\s+status)\b|\b(?:talk|speak|chat)\s+(?:to|with)\s+(?:(?:a|an|real|actual)\s+)*(?:human|person|agent|representative|someone|somebody)\b/i;

export function isCartOrAccountRequest(message: string): boolean {
  return CART_OR_ACCOUNT.test(message);
}

// Filler that hurts keyword (Solr) search; the vector index doesn't need this.
const FILLER = /\b(i|i'm|im|want|wanna|would|like|to|buy|get|need|looking|for|a|an|the|some|me|show|find|please|can|you|with|price|of|any|good|best)\b/gi;

interface Line {
  code: string;
  name: string;
  price?: string;
  stock?: string;
  last_known_price?: string;
  price_as_of?: string;
}

const money = (r: PriceRange) =>
  r.minPrice !== undefined && r.maxPrice !== undefined
    ? ` between $${r.minPrice} and $${r.maxPrice}`
    : r.maxPrice !== undefined
      ? ` up to $${r.maxPrice}`
      : r.minPrice !== undefined
        ? ` from $${r.minPrice}`
        : "";

/**
 * Answers one shopper message without the model. `reason` says why (shown as a
 * notice). Nothing is added to the conversation history, which is in the model
 * provider's format; the next message that reaches the model starts from the
 * history as it was.
 */
export async function answerWithoutModel(
  deps: Pick<AgentDeps, "occ" | "tools">,
  message: string,
  req: OccRequestContext,
  emit: (e: AgentEvent) => void,
  opts: { commerceUp: boolean; reason: string },
): Promise<{ source: "vector" | "keyword" | "none"; products: number }> {
  const { occ, tools } = deps;
  if (isCartOrAccountRequest(message)) {
    emit({ type: "notice", level: "info", text: opts.reason });
    emit({
      type: "text",
      delta:
        "I can't do cart, order or account actions right now because the assistant is unavailable. Nothing in your cart or orders was changed. " +
        "You can use the storefront's cart and account pages, or ask me again in a minute.",
    });
    return { source: "none", products: 0 };
  }
  const parsed = parsePriceRange(message);
  // "want to buy a camera" -> "camera": cleaner keyword search and reply heading.
  const range = { ...parsed, query: parsed.query.replace(FILLER, " ").replace(/\s+/g, " ").trim() || parsed.query };
  emit({ type: "notice", level: "info", text: opts.reason });

  type Result = { products?: Line[]; offline?: boolean; error?: string };
  const run = async (name: string, input: Record<string, unknown>): Promise<Result | undefined> => {
    emit({ type: "tool", name, status: "start" });
    const exec = await tools.execute({ id: `direct_${name}`, name, input }, { occ, req });
    emit({ type: "tool", name, status: exec.output ? "done" : "error" });
    if (!exec.output) return undefined;
    if (exec.output.ui) emit({ type: "ui", block: exec.output.ui });
    return exec.output.forModel as Result;
  };

  let source: "vector" | "keyword" | "none" = "none";
  let result: Result | undefined;
  if (tools.has("semantic_search")) {
    result = await run("semantic_search", { query: range.query, minPrice: range.minPrice, maxPrice: range.maxPrice });
    if (result?.products?.length) source = "vector";
  }
  if (source === "none" && opts.commerceUp) {
    result = await run("search_products", { text: range.query });
    if (result?.products?.length) source = "keyword";
  }

  const products = (result?.products ?? []).slice(0, 5);
  const lines: string[] = [];
  if (!products.length) {
    lines.push(
      opts.commerceUp || tools.has("semantic_search")
        ? `I couldn't find products matching "${range.query}"${money(range)}. Try a product type, brand or model name.`
        : "The store's catalog can't be reached right now either. Please try again in a few minutes.",
    );
  } else {
    lines.push(`Here are the closest catalog matches for "${range.query}"${money(range)}:`, "");
    for (const p of products) {
      const detail = result?.offline
        ? p.last_known_price
          ? `last known price ${p.last_known_price}${p.price_as_of ? ` as of ${p.price_as_of}` : ""}`
          : "price unavailable"
        : [p.price, p.stock].filter(Boolean).join(", ");
      lines.push(`- **${p.name}** (${p.code})${detail ? `: ${detail}` : ""}`);
    }
    lines.push(
      "",
      result?.offline
        ? "Live prices and stock can't be checked right now, so the current price may differ."
        : "These are search results, not personalised recommendations. Ask again shortly for comparisons and advice.",
    );
  }
  emit({ type: "text", delta: lines.join("\n") });
  return { source, products: products.length };
}
