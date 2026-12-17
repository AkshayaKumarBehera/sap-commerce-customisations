// Commerce events -> inbox messages (Phase 5b, design §6.4). Commerce's webhookservices POSTs an
// integration-object payload when an Order, StockLevel or Cart is saved (see the agenticcommerce
// webhook ImpEx); this turns them into short messages for the right user:
//   Order status change  -> the buyer/shopper (waiting for approval, approved, rejected, cancelled, completed)
//   StockLevel available -> users who asked the assistant for a back-in-stock alert on that product
//   Cart saved           -> tracked; untouched for N hours with items in it -> an idle-cart reminder
// Approvers are reached when they open the assistant: their own token lists the orders waiting for
// them (see refreshApprovals), so no approver lookup is needed on the Commerce side.
// The payload shape is read tolerantly (plain JSON or OData-style "d" wrapper, nested {code}/{uid}).
import type { Config } from "../config.ts";
import { OccUnavailableError, type OccClient } from "../occ/client.ts";
import type { Product } from "../occ/types.ts";
import { plainName } from "../tools/format.ts";
import { isPendingApproval } from "../tools/b2b/approvals.ts";
import type { Inbox } from "./inbox.ts";

type Json = Record<string, unknown>;

/** How long a back-in-stock event is retried while Commerce can't describe the product. */
const PENDING_STOCK_MS = 86_400_000;

/** The item in a webhook payload: plain object, OData `d`, or `d.results[0]`. */
export function payloadItem(body: unknown): Json {
  let o = (body ?? {}) as Json;
  if (o.d && typeof o.d === "object") o = o.d as Json;
  if (Array.isArray(o.results) && o.results[0]) o = o.results[0] as Json;
  return o;
}

/** A nested value as a string: "x", {code:"x"}, {uid:"x"}, {isocode:"x"}, {id:"x"}. */
export function str(v: unknown): string | undefined {
  if (typeof v === "string" && v) return v;
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object") {
    const o = v as Json;
    for (const k of ["code", "uid", "isocode", "id", "productCode"]) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  }
  return undefined;
}
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);

const STATUS_MESSAGES: Record<string, { title: (code: string) => string; text: (code: string, total?: string) => string; prompt: (code: string) => string }> = {
  PENDING_APPROVAL: {
    title: (c) => `Order ${c} is waiting for approval`,
    text: (c, t) => `Your order ${c}${t ? ` (${t})` : ""} is over your approval limit, so it went to your approver. It's processed once they approve it.`,
    prompt: (c) => `What's the status of order ${c}?`,
  },
  APPROVED: {
    title: (c) => `Order ${c} was approved`,
    text: (c, t) => `Your approver approved order ${c}${t ? ` (${t})` : ""}. It's now being processed.`,
    prompt: (c) => `What's the status of order ${c}?`,
  },
  REJECTED: {
    title: (c) => `Order ${c} was rejected`,
    text: (c) => `Your approver rejected order ${c}. You can see their comment on the order.`,
    prompt: (c) => `Why was order ${c} rejected, and what can I do?`,
  },
  CANCELLED: {
    title: (c) => `Order ${c} is cancelled`,
    text: (c) => `Order ${c} is cancelled.`,
    prompt: (c) => `Tell me about order ${c}.`,
  },
  COMPLETED: {
    title: (c) => `Order ${c} is complete`,
    text: (c) => `Order ${c} has been completed.`,
    prompt: (c) => `Where is my order ${c}?`,
  },
};

export class ProactiveEvents {
  private readonly money: Intl.NumberFormat;

  constructor(
    private readonly cfg: Config,
    private readonly occ: OccClient,
    readonly inbox: Inbox,
    private readonly now: () => number = Date.now,
  ) {
    this.money = new Intl.NumberFormat("en-US", { style: "currency", currency: cfg.curr });
  }

  /** Order saved: tell the user about status changes worth knowing. Other sites' orders are ignored. */
  order(body: unknown): string {
    const o = payloadItem(body);
    const code = str(o.code);
    const status = str(o.status)?.toUpperCase();
    const uid = str(o.user);
    const site = str(o.site);
    if (!code || !status || !uid) return "ignored: missing code, status or user";
    if (site && site !== this.cfg.baseSite) return `ignored: site ${site}`;
    // An order placed from a cart: that cart is gone, so no idle reminder for it.
    for (const [k, c] of this.inbox.carts) if (c.uid === uid && c.modifiedAt <= this.now()) this.inbox.carts.delete(k);
    const m = STATUS_MESSAGES[status];
    if (!m) return `ignored: status ${status}`;
    const total = num(o.totalPrice);
    const added = this.inbox.add(uid, {
      kind: status === "PENDING_APPROVAL" ? "approval_needed" : "order_status",
      title: m.title(code),
      text: m.text(code, total !== undefined ? this.money.format(total) : undefined),
      prompt: m.prompt(code),
      ref: `order:${code}:${status}`,
    });
    return added ? `told ${uid}: ${status}` : "already told";
  }

  /** StockLevel saved: when a watched product is available again, tell its watchers once. */
  async stock(body: unknown): Promise<string> {
    const s = payloadItem(body);
    const code = str(s.productCode) ?? str(s.product);
    const available = num(s.available) ?? 0;
    const status = str(s.inStockStatus)?.toLowerCase();
    if (!code) return "ignored: no product code";
    const before = this.inbox.stock.get(code);
    this.inbox.stock.set(code, available);
    this.inbox.persist();
    const inStock = available > 0 || status === "forceinstock";
    if (!inStock || status === "forceoutofstock") return "not in stock";
    const watchers = this.inbox.watchers(code);
    if (!watchers.length) return before !== undefined && before <= 0 ? "back, but nobody watches it here" : "no watchers";
    // The product's name and price for the message. Watches are per service (set through this site's
    // assistant), so a failed lookup means Commerce is down or still starting (an ImpEx import run with
    // the server stopped, a restart): keep the event and retry, for up to a day.
    let p: Product | undefined;
    try {
      p = await this.occ.get<Product>(`/products/${encodeURIComponent(code)}`, { fields: "code,name,price(FULL)" }, {});
    } catch (err) {
      const since = this.inbox.pendingStock.get(code) ?? this.now();
      if (this.now() - since > PENDING_STOCK_MS) {
        this.inbox.pendingStock.delete(code);
        this.inbox.persist();
        return `gave up: ${err instanceof Error ? err.message : String(err)}`;
      }
      this.inbox.pendingStock.set(code, since);
      this.inbox.persist();
      return err instanceof OccUnavailableError ? "Commerce unreachable: will retry" : "product lookup failed: will retry";
    }
    if (this.inbox.pendingStock.delete(code)) this.inbox.persist();
    if (!p) return "ignored: no product";
    const name = plainName(p.name, code);
    const price = p.price?.formattedValue;
    for (const uid of watchers) {
      this.inbox.add(uid, {
        kind: "back_in_stock",
        title: `${name} is back in stock`,
        text: `The ${name} you asked about is available again${price ? ` (${price})` : ""}.`,
        prompt: `Add the ${name} (${code}) to my cart.`,
        ref: `stock:${code}:${Math.floor(this.now() / 86_400_000)}`,
      });
      this.inbox.watch(uid, code, false); // told once; the store's own alert still applies
    }
    return `told ${watchers.length} watcher(s)`;
  }

  /** Retries stock events kept while Commerce was unreachable, with the last known availability. */
  async retryPendingStock(): Promise<number> {
    let told = 0;
    for (const code of [...this.inbox.pendingStock.keys()]) {
      const r = await this.stock({ productCode: code, available: this.inbox.stock.get(code) ?? 0 });
      if (r === "not in stock" || r === "no watchers") this.inbox.pendingStock.delete(code);
      if (r.startsWith("told")) told++;
      if (r.startsWith("gave up")) console.warn(`[proactive] stock ${code}: ${r}`);
    }
    this.inbox.persist();
    return told;
  }

  /** Cart saved: remember the latest activity of signed-in users' open carts on this site. */
  cart(body: unknown): string {
    const c = payloadItem(body);
    const code = str(c.code);
    const uid = str(c.user);
    const site = str(c.site);
    if (!code || !uid || uid === "anonymous") return "ignored: anonymous or missing";
    if (site && site !== this.cfg.baseSite) return `ignored: site ${site}`;
    if (c.saveTime) {
      this.inbox.carts.delete(code); // a saved cart isn't idle, it's put away on purpose
      this.inbox.persist();
      return "saved cart: not tracked";
    }
    // The Commerce cart event carries totalPrice (the item count isn't an attribute); tests may send counts.
    const counted = num(c.totalUnitCount) ?? (Array.isArray(c.entries) ? c.entries.reduce((n: number, e) => n + (num((e as Json).quantity) ?? 1), 0) : undefined);
    const units = counted ?? ((num(c.totalPrice) ?? 0) > 0 ? -1 : 0);
    const modified = Date.parse(str(c.modifiedtime) ?? "") || this.now();
    const prev = this.inbox.carts.get(code);
    this.inbox.carts.set(code, { uid, code, units, modifiedAt: modified, ...(prev?.remindedFor ? { remindedFor: prev.remindedFor } : {}) });
    this.inbox.persist();
    return `tracked (${units < 0 ? "has items" : `${units} units`})`;
  }

  /** Reminds users about carts with items left untouched for idleMs (once per cart version). */
  sweepIdleCarts(idleMs: number): number {
    let n = 0;
    for (const c of this.inbox.carts.values()) {
      if (c.units === 0 || this.now() - c.modifiedAt < idleMs || c.remindedFor === c.modifiedAt) continue;
      const items = c.units < 0 ? "items" : `${c.units} ${c.units === 1 ? "item" : "items"}`;
      const added = this.inbox.add(c.uid, {
        kind: "idle_cart",
        title: "You left items in your cart",
        text: `Your cart still has ${items}. You can check out, save the cart for later${this.cfg.siteChannel === "b2c" ? ", or see if one of your coupons applies" : ""}.`,
        prompt: this.cfg.siteChannel === "b2c" ? "Show my cart and any coupons I have." : "Show my cart.",
        ref: `cart:${c.code}:${c.modifiedAt}`,
      });
      c.remindedFor = c.modifiedAt;
      if (added) n++;
    }
    if (n) this.inbox.persist();
    return n;
  }

  /**
   * Approvers: orders waiting for them, read with their own token when they open the assistant.
   * Adds one message per approval not seen before. Not an approver (401/403): nothing.
   */
  async refreshApprovals(uid: string, token: string): Promise<void> {
    if (this.cfg.siteChannel !== "b2b") return;
    const res = await this.occ
      .get<{ orderApprovals?: { code?: string; order?: { code?: string; totalPrice?: { formattedValue?: string }; purchaseOrderNumber?: string; orgCustomer?: { name?: string }; status?: string; statusDisplay?: string } }[] }>(
        "/users/current/orderapprovals",
        { fields: "orderApprovals(code,order(code,status,statusDisplay,totalPrice(FULL),purchaseOrderNumber,orgCustomer(name)))", pageSize: 20 },
        { accessToken: token },
      )
      .catch(() => undefined);
    if (!res) return;
    const open = new Set((res.orderApprovals ?? []).filter((a) => a.code && isPendingApproval(a.order)).map((a) => `approval:${a.code}`));
    // Approvals decided since they were announced (by this approver elsewhere, or another one).
    this.inbox.settle(uid, (m) => m.kind !== "approval_needed" || !m.ref.startsWith("approval:") || open.has(m.ref));
    for (const a of res.orderApprovals ?? []) {
      const order = a.order?.code;
      if (!a.code || !order || !isPendingApproval(a.order)) continue;
      const who = a.order?.orgCustomer?.name;
      const total = a.order?.totalPrice?.formattedValue;
      this.inbox.add(uid, {
        kind: "approval_needed",
        title: `Order ${order} needs your approval`,
        text: `${who ?? "A buyer"} placed order ${order}${total ? ` for ${total}` : ""}${a.order?.purchaseOrderNumber ? ` (PO ${a.order.purchaseOrderNumber})` : ""}. It waits for your decision.`,
        prompt: `Show approval ${a.code} for order ${order}: who ordered what, and why it needs approval.`,
        ref: `approval:${a.code}`,
      });
    }
  }
}
