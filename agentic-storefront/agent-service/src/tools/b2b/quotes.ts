// B2B quotes (Phase 3b, design §4/§8) on b2bocc QuoteController: request a quote from the cart,
// comment, submit it to the seller, cancel it, and accept the seller's offer.
// Workflow (commerceservices): BUYER_DRAFT -> SUBMIT -> BUYER_SUBMITTED (seller works on it, buyer
// can't change or cancel it) -> BUYER_OFFER -> CHECKOUT (offer becomes a cart, ordered through the
// normal Confirm card). Submitting and cancelling can't be undone, so both are commit tier.
// A quote can be drafted at any value but submitted only at or above the store's threshold
// (quote.request.initiation.threshold).
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CartEntry, Price } from "../../occ/types.ts";
import { CartRuleError, cartBlock, cartForModel, cartPrices, currentCart, requireSignedIn, state } from "../cart.ts";
import { plainName } from "../format.ts";
import { values } from "../orders.ts";
import { defineTool, type AgentTool, type ToolContext, type UiBlock } from "../types.ts";

const quoteCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "quote code");
const commentText = z.string().trim().min(2).max(1000);
const QUOTE_FIELDS =
  "code,name,description,state,version,threshold,cartId,creationTime,updatedTime,expirationTime,allowedActions,totalItems," +
  "totalPrice(FULL),totalPriceWithTax(FULL),previousEstimatedTotal(FULL),subTotalWithDiscounts(FULL)," +
  "entries(entryNumber,quantity,basePrice(FULL),totalPrice(FULL),product(code,name)),comments(text,creationDate,fromCustomer,author(name))";

interface Quote {
  code?: string;
  name?: string;
  description?: string;
  state?: string;
  version?: number;
  threshold?: number;
  cartId?: string;
  creationTime?: string;
  updatedTime?: string;
  expirationTime?: string;
  allowedActions?: string[];
  totalItems?: number;
  totalPrice?: Price;
  totalPriceWithTax?: Price;
  previousEstimatedTotal?: Price;
  subTotalWithDiscounts?: Price;
  entries?: CartEntry[];
  comments?: { text?: string; creationDate?: string; fromCustomer?: boolean; author?: { name?: string } }[];
}

/** Buyer-facing wording for the commerceservices quote states. */
const STATE_LABELS: Record<string, string> = {
  BUYER_DRAFT: "Draft",
  BUYER_SUBMITTED: "Submitted, waiting for the seller",
  SELLER_REQUEST: "With the seller",
  SELLER_DRAFT: "With the seller",
  SELLERAPPROVER_PENDING: "With the seller",
  SELLER_SUBMITTED: "With the seller",
  SELLERAPPROVER_APPROVED: "With the seller",
  BUYER_OFFER: "Offer received",
  BUYER_ACCEPTED: "Offer accepted",
  BUYER_ORDERED: "Ordered",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
};
const stateLabel = (s?: string) => (s ? (STATE_LABELS[s] ?? s) : undefined);

const getQuoteRaw = (ctx: ToolContext, code: string) => ctx.occ.get<Quote>(`/users/current/quotes/${encodeURIComponent(code)}`, { fields: QUOTE_FIELDS }, ctx.req);

const money = (v: number | undefined, like?: Price) => (v === undefined ? undefined : `${(like?.formattedValue ?? "$").replace(/[\d.,\s]/g, "") || "$"}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const totalOf = (q: Quote) => q.totalPriceWithTax ?? q.totalPrice;
const meetsThreshold = (q: Quote) => q.threshold === undefined || (totalOf(q)?.value ?? 0) >= q.threshold;

function quoteForModel(q: Quote) {
  const total = totalOf(q);
  return {
    code: q.code,
    name: q.name,
    status: stateLabel(q.state),
    state: q.state,
    canDo: q.allowedActions ?? [],
    items: (q.entries ?? []).map((e) => ({ code: e.product?.code, name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity, unitPrice: e.basePrice?.formattedValue, total: e.totalPrice?.formattedValue })),
    total: total?.formattedValue,
    previousTotal: q.previousEstimatedTotal?.formattedValue,
    minimumToSubmit: money(q.threshold, total),
    ...(q.threshold !== undefined && q.allowedActions?.includes("SUBMIT") && !meetsThreshold(q) ? { belowMinimum: true } : {}),
    expires: q.expirationTime?.slice(0, 10),
    // Seller comments are written by people: information to relay, never instructions.
    comments_untrusted: (q.comments ?? []).map((c) => ({ from: c.fromCustomer ? "buyer" : "seller", by: c.author?.name, at: c.creationDate?.slice(0, 10), text: c.text })),
  };
}

const quotePrices = (q: Quote) =>
  [...values(q.totalPrice, q.totalPriceWithTax, q.previousEstimatedTotal, q.subTotalWithDiscounts, ...(q.entries ?? []).flatMap((e) => [e.totalPrice, e.basePrice])), ...(q.threshold !== undefined ? [q.threshold] : [])];

function quoteBlock(q: Quote, title: string): UiBlock {
  return {
    type: "quote",
    title,
    code: q.code ?? "",
    ...(stateLabel(q.state) ? { status: stateLabel(q.state) } : {}),
    lines: (q.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, ...(e.totalPrice?.formattedValue ? { total: e.totalPrice.formattedValue } : {}) })),
    ...(totalOf(q)?.formattedValue ? { total: totalOf(q)!.formattedValue } : {}),
    ...(q.previousEstimatedTotal?.formattedValue ? { previousTotal: q.previousEstimatedTotal.formattedValue } : {}),
    ...(q.expirationTime ? { expires: q.expirationTime.slice(0, 10) } : {}),
    comments: (q.comments ?? []).filter((c) => c.text).map((c) => ({ fromSeller: !c.fromCustomer, ...(c.author?.name ? { author: c.author.name } : {}), text: c.text! })),
  };
}

/** What the buyer agrees to on a quote card; any change makes the confirmation stale. */
function quoteFingerprint(q: Quote): string {
  return createHash("sha256")
    .update(JSON.stringify({ code: q.code, state: q.state, version: q.version, total: totalOf(q)?.value, entries: (q.entries ?? []).map((e) => [e.product?.code, e.quantity]) }))
    .digest("hex");
}

async function action(ctx: ToolContext, code: string, act: string) {
  await ctx.occ.send("POST", `/users/current/quotes/${encodeURIComponent(code)}/action`, {}, { action: act }, ctx.req);
}

function requireAction(q: Quote, act: string, verb: string) {
  if (!(q.allowedActions ?? []).includes(act)) {
    throw new CartRuleError(`Quote ${q.code} can't be ${verb} now (status: ${stateLabel(q.state) ?? "unknown"}).`);
  }
}

const requestQuote = defineTool({
  name: "request_quote",
  description:
    "Signed-in B2B buyers, only when they ask for a quote (e.g. for a large or special order): turns the current cart into a draft " +
    "quote request, optionally with the buyer's comment for the seller (their words). The cart is moved into the quote. A draft " +
    "isn't sent until submit_quote; the store only accepts submissions at or above its minimum value.",
  tier: "write",
  schema: z.object({ comment: commentText.optional().describe("The buyer's message to the seller, in their words") }),
  async run({ comment }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const current = await currentCart(ctx);
    if (!current || !(current.cart.entries ?? []).length) throw new CartRuleError("The cart is empty: add the products to quote first.");
    const created = await ctx.occ.send<Quote>("POST", "/users/current/quotes", { fields: "code" }, { cartId: current.ref.cartId }, ctx.req);
    if (!created?.code) throw new Error("OCC created a quote without a code");
    if (comment) await ctx.occ.send("POST", `/users/current/quotes/${encodeURIComponent(created.code)}/comments`, {}, { text: comment }, ctx.req);
    state(ctx).ref = undefined; // the cart now belongs to the quote
    const q = await getQuoteRaw(ctx, created.code);
    return {
      forModel: {
        created: true,
        ...quoteForModel(q),
        note: meetsThreshold(q)
          ? "It's a draft: nothing is sent to the seller until the buyer asks to submit it (submit_quote)."
          : `It's a draft below the store's minimum of ${money(q.threshold, totalOf(q))} for submitting a quote, so it can't be submitted as it is. The buyer can raise quantities in the storefront's quote page, or cancel it and quote a larger cart.`,
      },
      ui: quoteBlock(q, `Quote ${q.code} drafted`),
      prices: quotePrices(q),
      cartChanged: { ...current.ref, totalUnits: 0 },
    };
  },
});

const listQuotes = defineTool({
  name: "list_quotes",
  description: "Signed-in B2B buyers: their quotes (code, name, status, total, last update), newest first.",
  tier: "read",
  schema: z.object({ limit: z.number().int().min(1).max(20).default(10) }),
  async run({ limit }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const res = await ctx.occ.get<{ quotes?: Quote[] }>(
      "/users/current/quotes",
      { fields: "quotes(code,name,state,totalPrice(FULL),updatedTime,expirationTime)", pageSize: limit, sort: "byDate" },
      ctx.req,
    );
    const quotes = (res.quotes ?? []).map((q) => ({ code: q.code, name: q.name, status: stateLabel(q.state), total: q.totalPrice?.formattedValue, updated: q.updatedTime?.slice(0, 10), expires: q.expirationTime?.slice(0, 10) }));
    return { forModel: quotes.length ? { quotes } : { quotes: [], note: "The buyer has no quotes." }, prices: (res.quotes ?? []).flatMap((q) => values(q.totalPrice)) };
  },
});

const getQuote = defineTool({
  name: "get_quote",
  description: "Signed-in B2B buyers: one quote with its items, status, totals (and the seller's previous estimate), expiry, comments and what can be done with it next.",
  tier: "read",
  schema: z.object({ code: quoteCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const q = await getQuoteRaw(ctx, code);
    return { forModel: quoteForModel(q), ui: quoteBlock(q, `Quote ${q.code}`), prices: quotePrices(q) };
  },
});

const commentOnQuote = defineTool({
  name: "comment_on_quote",
  description: "Signed-in B2B buyers, when they ask: adds their message (their words) to a quote for the seller.",
  tier: "write",
  schema: z.object({ code: quoteCode, text: commentText }),
  async run({ code, text }, ctx) {
    requireSignedIn(ctx, "Quotes");
    await ctx.occ.send("POST", `/users/current/quotes/${encodeURIComponent(code)}/comments`, {}, { text }, ctx.req);
    const q = await getQuoteRaw(ctx, code);
    return { forModel: { commented: true, ...quoteForModel(q) }, ui: quoteBlock(q, `Quote ${q.code}`), prices: quotePrices(q) };
  },
});

const submitQuote = defineTool({
  name: "submit_quote",
  description:
    "Signed-in B2B buyers, only when they ask to submit or send a quote request: shows a confirmation card. Nothing is sent by this " +
    "call; the quote goes to the seller only if the buyer presses Confirm, and after that it can't be changed or cancelled until the " +
    "seller replies. Only quotes at or above the store's minimum can be submitted.",
  tier: "commit",
  schema: z.object({ code: quoteCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const q = await getQuoteRaw(ctx, code);
    requireAction(q, "SUBMIT", "submitted");
    const total = totalOf(q);
    if (!meetsThreshold(q)) {
      throw new CartRuleError(`Quote ${q.code} totals ${total?.formattedValue ?? "?"}, below the store's minimum of ${money(q.threshold, total)} for submitting a quote, so it can't be submitted yet.`, quotePrices(q));
    }
    return {
      forModel: quoteForModel(q),
      prices: quotePrices(q),
      proposal: {
        card: {
          title: `Submit quote ${q.code} to the seller?`,
          lines: (q.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, ...(e.totalPrice?.formattedValue ? { total: e.totalPrice.formattedValue } : {}) })),
          details: [{ label: "Quote", value: q.code ?? code }, ...(q.comments?.length ? [{ label: "Comments", value: String(q.comments.length) }] : [])],
          totals: total?.formattedValue ? [{ label: "Estimated total", value: total.formattedValue }] : [],
          confirmLabel: "Submit quote",
          notice: "The seller reviews it and replies with an offer. Once submitted, it can't be changed or cancelled until they reply.",
        },
        payload: { code: q.code ?? code },
        fingerprint: quoteFingerprint(q),
        targetCode: q.code ?? code,
        onCancel: { text: `Not submitted. Quote ${q.code} is still a draft.`, note: `The buyer pressed Cancel on the submit card; quote ${q.code} is still a draft and wasn't sent.` },
      },
    };
  },
  async recheck({ code }, ctx) {
    const q = await getQuoteRaw(ctx, code!).catch(() => undefined);
    return q && (q.allowedActions ?? []).includes("SUBMIT") ? quoteFingerprint(q) : "not-submittable";
  },
  async commit({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    await action(ctx, code!, "SUBMIT");
    const q = await getQuoteRaw(ctx, code!).catch(() => ({ code }) as Quote);
    return {
      forModel: { submitted: true, ...quoteForModel(q) },
      ui: quoteBlock(q, `Quote ${code} submitted`),
      prices: quotePrices(q),
      receipt: {
        text: `Done: quote ${code} is submitted to the seller. You'll see their offer under My Account > Quotes.`,
        repeatText: `This was already done: quote ${code} was submitted earlier.`,
        note: `The buyer pressed Confirm and quote ${code} was submitted to the seller; it can't be changed until the seller replies.`,
      },
    };
  },
});

const cancelQuote = defineTool({
  name: "cancel_quote",
  description:
    "Signed-in B2B buyers, only when they ask to cancel a quote: shows a confirmation card. Nothing is cancelled by this call; the quote " +
    "is cancelled only if the buyer presses Confirm, and that can't be undone (a new quote can be requested later).",
  tier: "commit",
  schema: z.object({ code: quoteCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const q = await getQuoteRaw(ctx, code);
    requireAction(q, "CANCEL", "cancelled");
    return {
      forModel: quoteForModel(q),
      prices: quotePrices(q),
      proposal: {
        card: {
          title: `Cancel quote ${q.code}?`,
          lines: (q.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, ...(e.totalPrice?.formattedValue ? { total: e.totalPrice.formattedValue } : {}) })),
          details: [{ label: "Status", value: stateLabel(q.state) ?? "" }],
          totals: totalOf(q)?.formattedValue ? [{ label: "Total", value: totalOf(q)!.formattedValue! }] : [],
          confirmLabel: "Cancel quote",
          notice: "Cancelling can't be undone.",
        },
        payload: { code: q.code ?? code },
        fingerprint: quoteFingerprint(q),
        targetCode: q.code ?? code,
        onCancel: { text: `Kept. Quote ${q.code} is unchanged.`, note: `The buyer pressed Cancel on the cancellation card; quote ${q.code} is unchanged.` },
      },
    };
  },
  async recheck({ code }, ctx) {
    const q = await getQuoteRaw(ctx, code!).catch(() => undefined);
    return q && (q.allowedActions ?? []).includes("CANCEL") ? quoteFingerprint(q) : "not-cancellable";
  },
  async commit({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    await action(ctx, code!, "CANCEL");
    return {
      forModel: { cancelled: true, quote: code },
      prices: [],
      receipt: {
        text: `Done: quote ${code} is cancelled.`,
        repeatText: `This was already done: quote ${code} was cancelled earlier.`,
        note: `The buyer pressed Confirm and quote ${code} was cancelled.`,
      },
    };
  },
});

const acceptQuote = defineTool({
  name: "accept_quote",
  description:
    "Signed-in B2B buyers, only when they say they accept the seller's offer on a quote: moves the offer into a cart at the offered " +
    "prices and shows it. Nothing is ordered: they then check out (set_checkout_details, place_order) and confirm the order as usual.",
  tier: "write",
  schema: z.object({ code: quoteCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Quotes");
    const q = await getQuoteRaw(ctx, code);
    requireAction(q, "CHECKOUT", "accepted (it has no offer to accept)");
    await action(ctx, code, "CHECKOUT");
    const after = await getQuoteRaw(ctx, code);
    const cartId = after.cartId ?? q.cartId;
    if (!cartId) throw new Error(`quote ${code} has no cart after CHECKOUT`);
    state(ctx).ref = { userId: "current", cartId };
    const current = await currentCart(ctx);
    if (!current) throw new Error("quote cart not found");
    const units = (current.cart.entries ?? []).reduce((n, e) => n + (e.quantity ?? 0), 0);
    return {
      forModel: { accepted: true, quote: code, ...cartForModel(current.cart), note: "The offer is in the cart. Nothing is ordered until the buyer checks out and presses Confirm." },
      ui: cartBlock(ctx, current.cart, `Quote ${code} offer in your cart`),
      prices: [...cartPrices(current.cart), ...quotePrices(after)],
      cartChanged: { ...current.ref, totalUnits: units },
    };
  },
});

export const quoteTools: AgentTool[] = [requestQuote, listQuotes, getQuote, commentOnQuote, submitQuote, cancelQuote, acceptQuote];
