// B2B buying (Phase 3a, design §4/§8): checkout on account with a cost centre and an optional
// purchase order number, the cost centres and budgets the buyer may charge, and reorder from a
// past order. Uses b2bocc (B2BCartsController, B2BOrdersController, B2BCostCentersController).
// place_order is commit tier like the B2C one: the model's call only proposes; the order is placed
// when the buyer presses Confirm. Orders over the buyer's limit go to their approver
// (b2bapprovalprocess), which the receipt says.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Cart, CostCenter, DeliveryMode, Order } from "../../occ/types.ts";
import { CartRuleError, cartBlock, cartForModel, cartPath, cartPrices, currentCart, requireSignedIn, state } from "../cart.ts";
import { plainName } from "../format.ts";
import { ADDRESS, MODE, checkoutCart as cartFor, choose, id, modeLabel, orderBlock, orderCode, orderStatusLabel, values } from "../orders.ts";
import { defineTool, type AgentTool, type ToolContext } from "../types.ts";

export const CHECKOUT_FIELDS =
  `code,guid,totalUnitCount,entries(entryNumber,quantity,totalPrice(FULL),product(code,name)),subTotal(FULL),totalDiscounts(FULL),` +
  `deliveryCost(FULL),totalTax(FULL),totalPrice(FULL),totalPriceWithTax(FULL),deliveryAddress(${ADDRESS}),deliveryMode(${MODE}),` +
  `paymentType(code,displayName),purchaseOrderNumber,costCenter(code,name)`;
// Only fields the B2B order DTO has: an unknown field fails the response AFTER the order is
// placed (OCC converts the result last), which would look like a failure.
const PLACED_FIELDS =
  `code,status,statusDisplay,created,deliveryCost(FULL),totalTax(FULL),totalPriceWithTax(FULL),deliveryAddress(formattedAddress),` +
  `deliveryMode(name),purchaseOrderNumber,costCenter(name),entries(quantity,totalPrice(FULL),product(code,name,images(DEFAULT)))`;
// GET /costcenters rejects field projections (even its own "costCenters(...)"); only the levels
// work, and budgets come only with FULL.
const COST_CENTER_FIELDS = "FULL";
/** How long place_order waits for the approval process to classify a new order (4 x 1s); it can take longer. */
const APPROVAL_CHECKS = 4;
const APPROVAL_CHECK_MS = Number(process.env.AGENT_APPROVAL_CHECK_MS ?? 1000);
const poNumber = z.string().trim().min(1).max(40).regex(/^[\w ./#-]+$/, "PO number: letters, digits, spaces and . / # - _");

export const checkoutCart = (ctx: ToolContext) => cartFor(ctx, CHECKOUT_FIELDS);

async function costCenters(ctx: ToolContext): Promise<CostCenter[]> {
  const res = await ctx.occ.get<{ costCenters?: CostCenter[] }>("/costcenters", { fields: COST_CENTER_FIELDS }, ctx.req);
  return (res.costCenters ?? []).filter((c) => c.active === undefined || String(c.active) === "true");
}

const budgetsForModel = (c: CostCenter) =>
  (c.assignedBudgets ?? [])
    .filter((b) => b.active !== false)
    .map((b) => ({ name: b.name ?? b.code, limit: b.budget !== undefined ? `${b.currency?.symbol ?? ""}${b.budget.toFixed(2)}` : undefined, until: b.endDate?.slice(0, 10) }));

const costCenterForModel = (c: CostCenter) => ({
  id: c.code,
  name: c.name,
  unit: c.unit?.name,
  budgets: budgetsForModel(c),
  deliveryAddresses: (c.unit?.addresses ?? []).map((a) => ({ id: a.id, address: a.formattedAddress })),
});

const budgetValues = (list: CostCenter[]) => list.flatMap((c) => (c.assignedBudgets ?? []).flatMap((b) => (b.budget !== undefined ? [b.budget] : [])));

/** What the buyer agrees to on the card; any change makes the confirmation stale. */
export function fingerprint(cart: Cart): string {
  const basis = {
    code: cart.code,
    entries: (cart.entries ?? []).map((e) => [e.product?.code, e.quantity]),
    total: cart.totalPriceWithTax?.value ?? cart.totalPrice?.value,
    address: cart.deliveryAddress?.id,
    mode: cart.deliveryMode?.code,
    payment: cart.paymentType?.code,
    costCenter: cart.costCenter?.code,
    po: cart.purchaseOrderNumber ?? "",
  };
  return createHash("sha256").update(JSON.stringify(basis)).digest("hex");
}

export const payLabel = (cart: Cart) => (cart.paymentType?.code === "ACCOUNT" ? "Company account" : (cart.paymentType?.displayName ?? cart.paymentType?.code));

export function checkoutForModel(cart: Cart) {
  return {
    cart: cart.code,
    items: (cart.entries ?? []).map((e) => ({ code: e.product?.code, name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity, total: e.totalPrice?.formattedValue })),
    payWith: payLabel(cart),
    costCenter: cart.costCenter?.name,
    purchaseOrderNumber: cart.purchaseOrderNumber,
    deliverTo: cart.deliveryAddress?.formattedAddress,
    delivery: modeLabel(cart.deliveryMode),
    subtotal: cart.subTotal?.formattedValue,
    discounts: cart.totalDiscounts?.value ? cart.totalDiscounts.formattedValue : undefined,
    deliveryCost: cart.deliveryCost?.formattedValue,
    tax: cart.totalTax?.value ? cart.totalTax.formattedValue : undefined,
    total: (cart.totalPriceWithTax ?? cart.totalPrice)?.formattedValue,
  };
}

export const checkoutPrices = (cart: Cart) =>
  values(cart.subTotal, cart.totalDiscounts, cart.deliveryCost, cart.totalTax, cart.totalPrice, cart.totalPriceWithTax, cart.deliveryMode?.deliveryCost, ...(cart.entries ?? []).map((e) => e.totalPrice));

const listCostCenters = defineTool({
  name: "list_cost_centers",
  description:
    "Signed-in B2B buyers: the cost centres they may charge orders to, with each one's budgets (the limit and period) and the " +
    "delivery addresses of its business unit. For how much budget is left, use list_budgets.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    requireSignedIn(ctx, "Cost centres and budgets");
    const list = await costCenters(ctx);
    return {
      forModel: list.length ? { costCenters: list.map(costCenterForModel) } : { costCenters: [], note: "The buyer has no cost centres they can charge." },
      prices: budgetValues(list),
    };
  },
});

const getCheckoutOptions = defineTool({
  name: "get_checkout_options",
  description:
    "Signed-in B2B buyers: what checkout can use for the cart: their cost centres (with budgets and the unit's delivery addresses), " +
    "the delivery modes (once the cart has an address), and what the cart currently uses (cost centre, PO number, address, delivery).",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const [list, modes] = await Promise.all([
      costCenters(ctx),
      cart.deliveryAddress
        ? ctx.occ.get<{ deliveryModes?: DeliveryMode[] }>(`${cartPath(ref)}/deliverymodes`, { fields: `deliveryModes(${MODE})` }, ctx.req)
        : Promise.resolve({ deliveryModes: [] }),
    ]);
    return {
      forModel: {
        costCenters: list.map(costCenterForModel),
        deliveryModes: cart.deliveryAddress
          ? (modes.deliveryModes ?? []).map((m) => ({ id: m.code, name: m.name, cost: m.deliveryCost?.formattedValue }))
          : "Set a cost centre and address first (set_checkout_details) to see delivery modes.",
        current: checkoutForModel(cart),
      },
      prices: [...checkoutPrices(cart), ...budgetValues(list), ...(modes.deliveryModes ?? []).flatMap((m) => values(m.deliveryCost))],
    };
  },
});

const setCheckoutDetails = defineTool({
  name: "set_checkout_details",
  description:
    "Signed-in B2B buyers: set up the cart to pay on the company account: a cost centre, an optional purchase order number, a " +
    "delivery address of that cost centre's unit, and a delivery mode. Ids left out keep the cart's current choice, else use the only " +
    "or first cost centre, the unit's first address and the cheapest delivery. Only use ids from get_checkout_options or " +
    "list_cost_centers, and a PO number only if the buyer gave one. Reversible: it doesn't order or charge anything.",
  tier: "write",
  schema: z.object({
    costCenterId: id.optional(),
    purchaseOrderNumber: poNumber.optional(),
    addressId: id.optional(),
    deliveryModeId: id.optional(),
  }),
  async run({ costCenterId, purchaseOrderNumber, addressId, deliveryModeId }, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const path = cartPath(ref);

    // Account payment first: the cost centre and its addresses only apply to account orders.
    const po = purchaseOrderNumber ?? cart.purchaseOrderNumber;
    if (cart.paymentType?.code !== "ACCOUNT" || po !== cart.purchaseOrderNumber) {
      await ctx.occ.send("PUT", `${path}/paymenttype`, { paymentType: "ACCOUNT", ...(po ? { purchaseOrderNumber: po } : {}) }, undefined, ctx.req);
    }

    const list = await costCenters(ctx);
    const cc = choose(list, costCenterId, (c) => c.code, list.find((c) => c.code === cart.costCenter?.code), list[0]);
    if (!cc?.code) {
      throw new CartRuleError(costCenterId ? `Cost centre ${costCenterId} isn't one the buyer can charge. Call list_cost_centers.` : "The buyer has no cost centre to charge, so the order can't be placed on account. Send them to the storefront checkout.");
    }
    if (cc.code !== cart.costCenter?.code) await ctx.occ.send("PUT", `${path}/costcenter`, { costCenterId: cc.code }, undefined, ctx.req);

    const addresses = cc.unit?.addresses ?? [];
    const address = choose(addresses, addressId, (a) => a.id, addresses.find((a) => a.id === cart.deliveryAddress?.id), addresses.find((a) => a.defaultAddress), addresses[0]);
    if (!address?.id) {
      throw new CartRuleError(addressId ? `Address ${addressId} isn't an address of cost centre ${cc.name ?? cc.code}. Call get_checkout_options.` : `Cost centre ${cc.name ?? cc.code} has no delivery address.`);
    }
    // The B2B address rule (unit addresses only) is enforced on the orgUsers path.
    if (address.id !== cart.deliveryAddress?.id || cc.code !== cart.costCenter?.code) {
      await ctx.occ.send("PUT", `/orgUsers/current/carts/${encodeURIComponent(ref.cartId)}/addresses/delivery`, { addressId: address.id }, undefined, ctx.req);
    }

    const modes = (await ctx.occ.get<{ deliveryModes?: DeliveryMode[] }>(`${path}/deliverymodes`, { fields: `deliveryModes(${MODE})` }, ctx.req)).deliveryModes ?? [];
    const cheapest = [...modes].sort((a, b) => (a.deliveryCost?.value ?? 0) - (b.deliveryCost?.value ?? 0))[0];
    const mode = choose(modes, deliveryModeId, (m) => m.code, modes.find((m) => m.code === cart.deliveryMode?.code), cheapest);
    if (!mode?.code) throw new CartRuleError(deliveryModeId ? `Delivery mode ${deliveryModeId} isn't available. Call get_checkout_options.` : "No delivery mode is available for this address.");
    if (mode.code !== cart.deliveryMode?.code) await ctx.occ.send("PUT", `${path}/deliverymode`, { deliveryModeId: mode.code }, undefined, ctx.req);

    const updated = await ctx.occ.get<Cart>(path, { fields: CHECKOUT_FIELDS }, ctx.req);
    return {
      forModel: {
        ready: true,
        ...checkoutForModel(updated),
        budgets: budgetsForModel(cc),
        note: "Ready to place. Call place_order to show the buyer the confirmation card.",
      },
      prices: [...checkoutPrices(updated), ...budgetValues([cc]), ...modes.flatMap((m) => values(m.deliveryCost))],
    };
  },
});

const placeOrder = defineTool({
  name: "place_order",
  description:
    "Signed-in B2B buyers, only when they ask to place the order or check out: shows a confirmation card with the items, cost centre, " +
    "PO number, address, delivery and total, computed by the store. Nothing is ordered by this call; the order is placed only if the " +
    "buyer presses Confirm. Orders over their approval limit then wait for their approver. Call set_checkout_details first.",
  tier: "commit",
  schema: z.object({}),
  async run(_input, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const missing = [
      cart.paymentType?.code !== "ACCOUNT" && "account payment",
      !cart.costCenter && "cost centre",
      !cart.deliveryAddress && "delivery address",
      !cart.deliveryMode && "delivery mode",
    ].filter(Boolean);
    if (missing.length) throw new CartRuleError(`The cart has no ${missing.join(", ")} yet. Call set_checkout_details first.`);
    const total = (cart.totalPriceWithTax ?? cart.totalPrice)?.formattedValue ?? "";
    return {
      forModel: checkoutForModel(cart),
      prices: checkoutPrices(cart),
      proposal: {
        card: {
          title: "Place this order?",
          lines: (cart.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, total: e.totalPrice?.formattedValue })),
          details: [
            { label: "Pay with", value: payLabel(cart) ?? "" },
            { label: "Cost centre", value: cart.costCenter?.name ?? cart.costCenter?.code ?? "" },
            ...(cart.purchaseOrderNumber ? [{ label: "PO number", value: cart.purchaseOrderNumber }] : []),
            { label: "Deliver to", value: cart.deliveryAddress?.formattedAddress ?? "" },
            { label: "Delivery", value: modeLabel(cart.deliveryMode) ?? "" },
          ],
          totals: [
            ...(cart.subTotal?.formattedValue ? [{ label: "Subtotal", value: cart.subTotal.formattedValue }] : []),
            ...(cart.totalDiscounts?.value ? [{ label: "Discounts", value: `−${cart.totalDiscounts.formattedValue}` }] : []),
            ...(cart.deliveryCost?.formattedValue ? [{ label: "Delivery", value: cart.deliveryCost.formattedValue }] : []),
            ...(cart.totalTax?.value ? [{ label: "Tax", value: cart.totalTax.formattedValue ?? "" }] : []),
            { label: "Total", value: total },
          ],
          confirmLabel: `Place order · ${total}`,
          notice: "The order is charged to your company account and accepts the store's terms and conditions. If it's over your approval limit, it waits for your approver.",
        },
        payload: { cartCode: ref.cartId },
        fingerprint: fingerprint(cart),
        targetCode: ref.cartId,
        onCancel: { text: "Cancelled. Nothing was ordered, and your cart is unchanged.", note: "The buyer pressed Cancel on the order confirmation; nothing was ordered." },
      },
    };
  },
  async recheck({ cartCode }, ctx) {
    const cart = await ctx.occ.get<Cart>(`/users/current/carts/${encodeURIComponent(cartCode!)}`, { fields: CHECKOUT_FIELDS }, ctx.req).catch(() => undefined);
    return cart ? fingerprint(cart) : "gone";
  },
  async commit({ cartCode }, ctx) {
    requireSignedIn(ctx, "Placing an order");
    let order = await ctx.occ.send<Order>("POST", "/orgUsers/current/orders", { cartId: cartCode, termsChecked: "true", fields: PLACED_FIELDS }, undefined, ctx.req);
    if (!order?.code) throw new Error("OCC placed an order without a code");
    // b2bapprovalprocess runs after placement: an order over the buyer's limits turns
    // PENDING_APPROVAL a moment later. Re-read briefly so the receipt can say so.
    for (let i = 0; i < APPROVAL_CHECKS && order.status === "CREATED"; i++) {
      await new Promise((r) => setTimeout(r, APPROVAL_CHECK_MS));
      const again = await ctx.occ.get<Order>(`/users/current/orders/${encodeURIComponent(order.code!)}`, { fields: PLACED_FIELDS }, ctx.req).catch(() => undefined);
      if (again?.status) order = again;
    }
    if (ctx.cart?.ref?.cartId === cartCode) state(ctx).ref = undefined; // the cart became the order
    const total = order.totalPriceWithTax?.formattedValue;
    const awaitingApproval = /APPROVAL/i.test(order.status ?? "") || /approval/i.test(order.statusDisplay ?? "");
    // Still CREATED: the approval process hasn't classified it yet, so don't imply it needs no approval.
    const unclassified = order.status === "CREATED";
    const placed = `order ${order.code} is placed${total ? `, total ${total}` : ""}`;
    return {
      forModel: { placed: true, order: order.code, status: orderStatusLabel(order.status, order.statusDisplay), awaitingApproval, ...(unclassified ? { approvalCheckPending: true } : {}), total },
      ui: orderBlock(ctx, order, awaitingApproval ? `Order ${order.code} waiting for approval` : `Order ${order.code} placed`),
      prices: values(order.totalPriceWithTax, order.deliveryCost, order.totalTax, ...(order.entries ?? []).map((e) => e.totalPrice)),
      cartChanged: { userId: "current", cartId: cartCode!, totalUnits: 0 },
      receipt: {
        text: awaitingApproval
          ? `Done: ${placed}. It's over your approval limit, so it waits for your approver before it's processed. You'll find it under My Account > Order History.`
          : unclassified
            ? `Done: ${placed} on your company account. If it's over your approval limit, it goes to your approver before it's processed; ask me for its status any time. You'll find it under My Account > Order History.`
            : `Done: ${placed} on your company account. You'll find it under My Account > Order History.`,
        repeatText: `This was already done: order ${order.code} was placed earlier. Nothing new was ordered.`,
        note: `The buyer pressed Confirm and ${placed}${awaitingApproval ? "; it's waiting for their approver" : unclassified ? "; whether it needs approval wasn't known yet (get_order shows its status)" : ""}; the cart is now empty.`,
      },
    };
  },
});

const reorder = defineTool({
  name: "reorder",
  description:
    "Signed-in B2B buyers, only when they ask to reorder a past order: copies that order's items into a new cart (the current cart's " +
    "items aren't carried over) and shows it. The buyer can then change quantities and check out. Use an order code from list_orders.",
  tier: "write",
  schema: z.object({ orderCode }),
  async run({ orderCode: code }, ctx) {
    requireSignedIn(ctx, "Reordering");
    const res = await ctx.occ.send<{ cartModifications?: { statusCode?: string; quantity?: number; quantityAdded?: number; entry?: { product?: { code?: string; name?: string } } }[] }>(
      "POST",
      "/orgUsers/current/cartFromOrder",
      { orderCode: code, fields: "FULL" },
      undefined,
      ctx.req,
    );
    // cartFromOrder makes the new cart the buyer's current one; point the session at it.
    state(ctx).ref = undefined;
    const fresh = await ctx.occ.get<Cart>("/users/current/carts/current", { fields: "code" }, ctx.req);
    if (!fresh?.code) throw new Error("reorder created no cart");
    state(ctx).ref = { userId: "current", cartId: fresh.code };
    const current = await currentCart(ctx);
    if (!current) throw new Error("reorder cart not found");
    const notAdded = (res?.cartModifications ?? [])
      .filter((m) => m.statusCode && m.statusCode !== "success")
      .map((m) => ({ product: plainName(m.entry?.product?.name, m.entry?.product?.code ?? ""), status: m.statusCode, added: m.quantityAdded, wanted: m.quantity }));
    const units = (current.cart.entries ?? []).reduce((n, e) => n + (e.quantity ?? 0), 0);
    return {
      forModel: { reorderedFrom: code, ...cartForModel(current.cart), ...(notAdded.length ? { notAdded, note: "Tell the buyer which items couldn't be added in full." } : {}) },
      ui: cartBlock(ctx, current.cart, `Reorder of ${code}`, new Set((current.cart.entries ?? []).map((e) => e.entryNumber ?? -1))),
      prices: cartPrices(current.cart),
      cartChanged: { ...current.ref, totalUnits: units },
    };
  },
});

export const b2bCheckoutTools: AgentTool[] = [listCostCenters, getCheckoutOptions, setCheckoutDetails, placeOrder, reorder];
