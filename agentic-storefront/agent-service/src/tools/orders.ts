// Order history for signed-in shoppers (design §4), shared by B2C and B2B sites, plus the
// helpers both checkouts use. The channel-specific checkouts live in b2c/checkout.ts (saved
// card) and b2b/checkout.ts (account payment with cost centre and PO number).
import { z } from "zod";
import type { Cart, DeliveryMode, Order, PaymentDetails, Product } from "../occ/types.ts";
import { CartRuleError, cartPath, currentCart, requireSignedIn } from "./cart.ts";
import { plainName, toCard } from "./format.ts";
import { defineTool, type AgentTool, type CartRef, type ToolContext, type UiBlock } from "./types.ts";

/** Order statuses in plain words (B2B approval statuses come back from OCC as raw keys like "pending.approval"). */
const STATUS_LABELS: Record<string, string> = {
  PENDING_APPROVAL: "Waiting for approval",
  APPROVED: "Approved",
  REJECTED: "Rejected by the approver",
  PENDING_APPROVAL_FROM_MERCHANT: "Waiting for the seller's approval",
  REJECTED_BY_MERCHANT: "Rejected by the seller",
  ASSIGNED_TO_ADMIN: "With the company admin",
};
export function orderStatusLabel(status?: string, display?: string): string | undefined {
  if (status && STATUS_LABELS[status]) return STATUS_LABELS[status];
  if (display && !/^[a-z]+(\.[a-z]+)+$/i.test(display)) return display;
  return status ? status.charAt(0) + status.slice(1).toLowerCase().replace(/_/g, " ") : display;
}

export const ADDRESS = "id,formattedAddress,defaultAddress";
export const MODE = "code,name,description,deliveryCost(FULL)";
const ORDER_FIELDS =
  `code,status,statusDisplay,created,totalUnitCount,deliveryCost(FULL),totalTax(FULL),totalPriceWithTax(FULL),` +
  `deliveryAddress(formattedAddress),deliveryMode(name),paymentInfo(cardNumber,cardType(name)),purchaseOrderNumber,costCenter(name),` +
  `entries(quantity,totalPrice(FULL),product(code,name,images(DEFAULT)))`;
export const orderCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "order code");
export const id = z.string().min(1).max(64).regex(/^[\w-]+$/, "id");

export /**
 * The item the shopper asked for by id (undefined if it isn't in the list:
 * never silently swapped for another), or without an id the first fallback found.
 */
function choose<T>(list: T[], wanted: string | undefined, idOf: (t: T) => string | undefined, ...fallbacks: (T | undefined)[]): T | undefined {
  if (wanted) return list.find((t) => idOf(t) === wanted);
  return fallbacks.find((t) => t !== undefined);
}

export /** "Visa ending 1111, expires 12/2030": all the agent ever says about a card. */
function cardLabel(p: PaymentDetails | undefined): string | undefined {
  if (!p) return undefined;
  const last4 = p.cardNumber?.replace(/\D/g, "").slice(-4);
  return [p.cardType?.name ?? "Card", last4 ? `ending ${last4}` : "", p.expiryMonth && p.expiryYear ? `expires ${p.expiryMonth}/${p.expiryYear}` : ""]
    .filter(Boolean)
    .join(" ")
    .replace(/ expires/, ", expires");
}

export const modeLabel = (m: DeliveryMode | undefined) =>
  m ? [m.name ?? m.code, m.description ? `(${m.description})` : "", m.deliveryCost?.formattedValue ? `· ${m.deliveryCost.formattedValue}` : ""].filter(Boolean).join(" ") : undefined;

export const values = (...prices: ({ value?: number } | undefined)[]) => prices.flatMap((p) => (p?.value !== undefined ? [p.value] : []));

/** The signed-in shopper's cart with the given checkout fields; refuses an empty cart. */
export async function checkoutCart(ctx: ToolContext, fields: string): Promise<{ ref: CartRef; cart: Cart }> {
  requireSignedIn(ctx, "Checkout and orders");
  const current = await currentCart(ctx);
  if (!current || !(current.cart.entries ?? []).length) throw new CartRuleError("The cart is empty, so there's nothing to check out.");
  return { ref: current.ref, cart: await ctx.occ.get<Cart>(cartPath(current.ref), { fields }, ctx.req) };
}

export function orderBlock(ctx: ToolContext, o: Order, title: string): UiBlock {
  return {
    type: "order",
    title,
    code: o.code ?? "",
    ...(orderStatusLabel(o.status, o.statusDisplay) ? { status: orderStatusLabel(o.status, o.statusDisplay) } : {}),
    ...(o.created ? { placed: o.created.slice(0, 10) } : {}),
    lines: (o.entries ?? []).map((e) => ({ product: toCard(ctx.occ, (e.product ?? { code: "" }) as Product), quantity: e.quantity ?? 0, total: e.totalPrice?.formattedValue })),
    details: [
      ...(o.deliveryAddress?.formattedAddress ? [{ label: "Deliver to", value: o.deliveryAddress.formattedAddress }] : []),
      ...(o.deliveryMode?.name ? [{ label: "Delivery", value: `${o.deliveryMode.name}${o.deliveryCost?.formattedValue ? ` · ${o.deliveryCost.formattedValue}` : ""}` }] : []),
      ...(o.paymentInfo ? [{ label: "Paid with", value: cardLabel(o.paymentInfo) ?? "" }] : []),
      ...(o.costCenter?.name ? [{ label: "Cost centre", value: o.costCenter.name }] : []),
      ...(o.purchaseOrderNumber ? [{ label: "PO number", value: o.purchaseOrderNumber }] : []),
    ],
    ...(o.totalPriceWithTax?.formattedValue ? { total: o.totalPriceWithTax.formattedValue } : {}),
  };
}

const listOrders = defineTool({
  name: "list_orders",
  description: "Signed-in shoppers: their most recent orders (code, date, status, total), newest first.",
  tier: "read",
  schema: z.object({ limit: z.number().int().min(1).max(20).default(5) }),
  async run({ limit }, ctx) {
    requireSignedIn(ctx, "Orders");
    const res = await ctx.occ.get<{ orders?: Order[] }>(
      "/users/current/orders",
      { fields: "orders(code,status,statusDisplay,placed,total(FULL))", pageSize: limit, sort: "byDate" },
      ctx.req,
    );
    const orders = res.orders ?? [];
    if (!orders.length) return { forModel: { orders: [], note: "The shopper has no orders yet." }, prices: [] };
    return {
      forModel: { orders: orders.map((o) => ({ code: o.code, placed: o.placed?.slice(0, 10), status: orderStatusLabel(o.status, o.statusDisplay), total: o.total?.formattedValue })) },
      ui: {
        type: "orders",
        title: "Your recent orders",
        orders: orders.map((o) => ({
          code: o.code ?? "",
          ...(o.placed ? { placed: o.placed.slice(0, 10) } : {}),
          ...(orderStatusLabel(o.status, o.statusDisplay) ? { status: orderStatusLabel(o.status, o.statusDisplay) } : {}),
          ...(o.total?.formattedValue ? { total: o.total.formattedValue } : {}),
        })),
      },
      prices: orders.flatMap((o) => values(o.total)),
    };
  },
});

const getOrder = defineTool({
  name: "get_order",
  description: "Signed-in shoppers: one of their orders by code (from list_orders or the shopper): items, status, delivery, payment and total.",
  tier: "read",
  schema: z.object({ code: orderCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Orders");
    const o = await ctx.occ.get<Order>(`/users/current/orders/${encodeURIComponent(code)}`, { fields: ORDER_FIELDS }, ctx.req);
    return {
      forModel: {
        code: o.code,
        placed: o.created?.slice(0, 10),
        status: orderStatusLabel(o.status, o.statusDisplay),
        items: (o.entries ?? []).map((e) => ({ code: e.product?.code, name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity, total: e.totalPrice?.formattedValue })),
        deliverTo: o.deliveryAddress?.formattedAddress,
        delivery: o.deliveryMode?.name,
        deliveryCost: o.deliveryCost?.formattedValue,
        paidWith: cardLabel(o.paymentInfo),
        costCenter: o.costCenter?.name,
        purchaseOrderNumber: o.purchaseOrderNumber,
        total: o.totalPriceWithTax?.formattedValue,
      },
      ui: orderBlock(ctx, o, `Order ${o.code}`),
      prices: values(o.totalPriceWithTax, o.deliveryCost, o.totalTax, ...(o.entries ?? []).map((e) => e.totalPrice)),
    };
  },
});

export const orderTools: AgentTool[] = [listOrders, getOrder];
