// B2C checkout (Phase 2a, design §4/§5): pay with the card saved in the shopper's account.
// The agent uses only what the shopper already saved: a delivery address and a payment
// method, referenced by id. Card numbers never pass through the agent (OCC returns them
// masked). place_order is commit tier: the model's call only proposes the order; it's placed
// when the shopper presses Confirm on the card, through ToolRegistry.confirm().
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Address, Cart, DeliveryMode, Order, PaymentDetails } from "../../occ/types.ts";
import { CartRuleError, cartPath, requireSignedIn, state } from "../cart.ts";
import { plainName } from "../format.ts";
import { ADDRESS, MODE, cardLabel, checkoutCart as cartFor, choose, id, modeLabel, orderBlock, values } from "../orders.ts";
import { defineTool, type AgentTool, type ToolContext } from "../types.ts";

const PAYMENT = "id,cardNumber,cardType(code,name),expiryMonth,expiryYear,defaultPayment";
const CHECKOUT_FIELDS =
  `code,guid,totalUnitCount,entries(entryNumber,quantity,totalPrice(FULL),product(code,name)),subTotal(FULL),totalDiscounts(FULL),` +
  `deliveryCost(FULL),totalTax(FULL),totalPrice(FULL),totalPriceWithTax(FULL),deliveryAddress(${ADDRESS}),deliveryMode(${MODE}),paymentInfo(${PAYMENT})`;
const ORDER_FIELDS =
  `code,status,statusDisplay,created,totalUnitCount,deliveryCost(FULL),totalTax(FULL),totalPriceWithTax(FULL),` +
  `deliveryAddress(formattedAddress),deliveryMode(name),paymentInfo(cardNumber,cardType(name)),` +
  `entries(quantity,totalPrice(FULL),product(code,name,images(DEFAULT)))`;
const checkoutCart = (ctx: ToolContext) => cartFor(ctx, CHECKOUT_FIELDS);

/** What the shopper agrees to on the card; any change makes the confirmation stale. */
function fingerprint(cart: Cart): string {
  const basis = {
    code: cart.code,
    entries: (cart.entries ?? []).map((e) => [e.product?.code, e.quantity]),
    total: cart.totalPriceWithTax?.value ?? cart.totalPrice?.value,
    address: cart.deliveryAddress?.id,
    mode: cart.deliveryMode?.code,
    payment: cart.paymentInfo?.id,
  };
  return createHash("sha256").update(JSON.stringify(basis)).digest("hex");
}

function checkoutForModel(cart: Cart) {
  return {
    cart: cart.code,
    items: (cart.entries ?? []).map((e) => ({ code: e.product?.code, name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity, total: e.totalPrice?.formattedValue })),
    deliverTo: cart.deliveryAddress?.formattedAddress,
    delivery: modeLabel(cart.deliveryMode),
    payWith: cardLabel(cart.paymentInfo),
    subtotal: cart.subTotal?.formattedValue,
    discounts: cart.totalDiscounts?.value ? cart.totalDiscounts.formattedValue : undefined,
    deliveryCost: cart.deliveryCost?.formattedValue,
    tax: cart.totalTax?.value ? cart.totalTax.formattedValue : undefined,
    total: (cart.totalPriceWithTax ?? cart.totalPrice)?.formattedValue,
  };
}

const cartPrices = (cart: Cart) =>
  values(cart.subTotal, cart.totalDiscounts, cart.deliveryCost, cart.totalTax, cart.totalPrice, cart.totalPriceWithTax, cart.deliveryMode?.deliveryCost, ...(cart.entries ?? []).map((e) => e.totalPrice));

const getCheckoutOptions = defineTool({
  name: "get_checkout_options",
  description:
    "Signed-in shoppers: the saved delivery addresses and payment methods in their account, the delivery modes for the cart " +
    "(once it has an address), and what the cart currently uses. Card numbers are masked; only ever mention the card type and last 4 digits.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const [addresses, payments, modes] = await Promise.all([
      ctx.occ.get<{ addresses?: Address[] }>("/users/current/addresses", { fields: `addresses(${ADDRESS})` }, ctx.req),
      ctx.occ.get<{ payments?: PaymentDetails[] }>("/users/current/paymentdetails", { fields: `payments(${PAYMENT})`, saved: "true" }, ctx.req),
      cart.deliveryAddress
        ? ctx.occ.get<{ deliveryModes?: DeliveryMode[] }>(`${cartPath(ref)}/deliverymodes`, { fields: `deliveryModes(${MODE})` }, ctx.req)
        : Promise.resolve({ deliveryModes: [] }),
    ]);
    return {
      forModel: {
        addresses: (addresses.addresses ?? []).map((a) => ({ id: a.id, address: a.formattedAddress, default: a.defaultAddress || undefined })),
        paymentMethods: (payments.payments ?? []).map((p) => ({ id: p.id, card: cardLabel(p), default: p.defaultPayment || undefined })),
        deliveryModes: cart.deliveryAddress
          ? (modes.deliveryModes ?? []).map((m) => ({ id: m.code, name: m.name, description: m.description, cost: m.deliveryCost?.formattedValue }))
          : "Set a delivery address first (set_checkout_details) to see delivery modes.",
        current: checkoutForModel(cart),
        ...(!(addresses.addresses ?? []).length || !(payments.payments ?? []).length
          ? { note: "The shopper has no saved address or payment method. The assistant can't add them: send the shopper to the storefront checkout to finish there." }
          : {}),
      },
      prices: [...cartPrices(cart), ...(modes.deliveryModes ?? []).flatMap((m) => values(m.deliveryCost))],
    };
  },
});

const setCheckoutDetails = defineTool({
  name: "set_checkout_details",
  description:
    "Signed-in shoppers: put a saved delivery address, a delivery mode and a saved payment method on the cart, ready for place_order. " +
    "Any id left out keeps the cart's current choice, else uses the account default (address, payment) or the cheapest delivery mode. " +
    "Only use ids from get_checkout_options. Reversible: it doesn't order or charge anything.",
  tier: "write",
  schema: z.object({
    addressId: id.optional(),
    deliveryModeId: id.optional(),
    paymentDetailsId: id.optional(),
  }),
  async run({ addressId, deliveryModeId, paymentDetailsId }, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const path = cartPath(ref);

    const addresses = (await ctx.occ.get<{ addresses?: Address[] }>("/users/current/addresses", { fields: `addresses(${ADDRESS})` }, ctx.req)).addresses ?? [];
    const address = choose(addresses, addressId, (a) => a.id, addresses.find((a) => a.id === cart.deliveryAddress?.id), addresses.find((a) => a.defaultAddress), addresses[0]);
    if (!address?.id) {
      throw new CartRuleError(
        addressId ? `Address ${addressId} isn't one of the shopper's saved addresses. Call get_checkout_options.` : "The shopper has no saved delivery address. Send them to the storefront checkout to add one; the assistant can't.",
      );
    }
    if (address.id !== cart.deliveryAddress?.id) await ctx.occ.send("PUT", `${path}/addresses/delivery`, { addressId: address.id }, undefined, ctx.req);

    const modes = (await ctx.occ.get<{ deliveryModes?: DeliveryMode[] }>(`${path}/deliverymodes`, { fields: `deliveryModes(${MODE})` }, ctx.req)).deliveryModes ?? [];
    const cheapest = [...modes].sort((a, b) => (a.deliveryCost?.value ?? 0) - (b.deliveryCost?.value ?? 0))[0];
    const mode = choose(modes, deliveryModeId, (m) => m.code, modes.find((m) => m.code === cart.deliveryMode?.code), cheapest);
    if (!mode?.code) {
      throw new CartRuleError(deliveryModeId ? `Delivery mode ${deliveryModeId} isn't available for this address. Call get_checkout_options.` : "No delivery mode is available for this address.");
    }
    if (mode.code !== cart.deliveryMode?.code) await ctx.occ.send("PUT", `${path}/deliverymode`, { deliveryModeId: mode.code }, undefined, ctx.req);

    const payments = (await ctx.occ.get<{ payments?: PaymentDetails[] }>("/users/current/paymentdetails", { fields: `payments(${PAYMENT})`, saved: "true" }, ctx.req)).payments ?? [];
    const payment = choose(payments, paymentDetailsId, (p) => p.id, payments.find((p) => p.id === cart.paymentInfo?.id), payments.find((p) => p.defaultPayment), payments[0]);
    if (!payment?.id) {
      throw new CartRuleError(
        paymentDetailsId
          ? `Payment method ${paymentDetailsId} isn't one of the shopper's saved ones. Call get_checkout_options.`
          : "The shopper has no saved payment method. Send them to the storefront checkout to pay there; the assistant never handles card details.",
      );
    }
    if (payment.id !== cart.paymentInfo?.id) await ctx.occ.send("PUT", `${path}/paymentdetails`, { paymentDetailsId: payment.id }, undefined, ctx.req);

    const updated = await ctx.occ.get<Cart>(path, { fields: CHECKOUT_FIELDS }, ctx.req);
    return {
      forModel: { ready: true, ...checkoutForModel(updated), note: "Ready to place. Call place_order to show the shopper the confirmation card." },
      prices: [...cartPrices(updated), ...modes.flatMap((m) => values(m.deliveryCost))],
    };
  },
});

const placeOrder = defineTool({
  name: "place_order",
  description:
    "Signed-in shoppers, only when they ask to place the order or check out: shows them a confirmation card with the items, address, " +
    "delivery, payment and total, computed by the store. Nothing is ordered or charged by this call; the order is placed only if the " +
    "shopper presses Confirm on the card. Call set_checkout_details first.",
  tier: "commit",
  schema: z.object({}),
  async run(_input, ctx) {
    const { ref, cart } = await checkoutCart(ctx);
    const missing = [!cart.deliveryAddress && "delivery address", !cart.deliveryMode && "delivery mode", !cart.paymentInfo && "payment method"].filter(Boolean);
    if (missing.length) throw new CartRuleError(`The cart has no ${missing.join(", ")} yet. Call set_checkout_details first.`);
    const total = (cart.totalPriceWithTax ?? cart.totalPrice)?.formattedValue ?? "";
    return {
      forModel: checkoutForModel(cart),
      prices: cartPrices(cart),
      proposal: {
        card: {
          title: "Place this order?",
          lines: (cart.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, total: e.totalPrice?.formattedValue })),
          details: [
            { label: "Deliver to", value: cart.deliveryAddress?.formattedAddress ?? "" },
            { label: "Delivery", value: modeLabel(cart.deliveryMode) ?? "" },
            { label: "Pay with", value: cardLabel(cart.paymentInfo) ?? "" },
          ],
          totals: [
            ...(cart.subTotal?.formattedValue ? [{ label: "Subtotal", value: cart.subTotal.formattedValue }] : []),
            ...(cart.totalDiscounts?.value ? [{ label: "Discounts", value: `−${cart.totalDiscounts.formattedValue}` }] : []),
            ...(cart.deliveryCost?.formattedValue ? [{ label: "Delivery", value: cart.deliveryCost.formattedValue }] : []),
            ...(cart.totalTax?.value ? [{ label: "Tax", value: cart.totalTax.formattedValue ?? "" }] : []),
            { label: "Total", value: total },
          ],
          confirmLabel: `Place order · ${total}`,
          notice: "Placing the order charges your saved card and accepts the store's terms and conditions.",
        },
        payload: { cartCode: ref.cartId },
        fingerprint: fingerprint(cart),
        targetCode: ref.cartId,
        onCancel: { text: "Cancelled. Nothing was ordered, and your cart is unchanged.", note: "The shopper pressed Cancel on the order confirmation; nothing was ordered." },
      },
    };
  },
  async recheck({ cartCode }, ctx) {
    const cart = await ctx.occ.get<Cart>(`/users/current/carts/${encodeURIComponent(cartCode!)}`, { fields: CHECKOUT_FIELDS }, ctx.req).catch(() => undefined);
    return cart ? fingerprint(cart) : "gone";
  },
  async commit({ cartCode }, ctx) {
    requireSignedIn(ctx, "Placing an order");
    const order = await ctx.occ.send<Order>("POST", "/users/current/orders", { cartId: cartCode, termsChecked: "true", fields: ORDER_FIELDS }, undefined, ctx.req);
    if (!order?.code) throw new Error("OCC placed an order without a code");
    if (ctx.cart?.ref?.cartId === cartCode) state(ctx).ref = undefined; // the cart became the order
    const total = order.totalPriceWithTax?.formattedValue;
    return {
      forModel: { placed: true, order: order.code, status: order.statusDisplay ?? order.status, total: order.totalPriceWithTax?.formattedValue },
      ui: orderBlock(ctx, order, `Order ${order.code} placed`),
      prices: values(order.totalPriceWithTax, order.deliveryCost, order.totalTax, ...(order.entries ?? []).map((e) => e.totalPrice)),
      cartChanged: { userId: "current", cartId: cartCode!, totalUnits: 0 },
      receipt: {
        text: `Done: order ${order.code} is placed${total ? `, total ${total}` : ""}. You'll find it under My Account > Order History.`,
        repeatText: `This was already done: order ${order.code} was placed earlier. Nothing new was ordered.`,
        note: `The shopper pressed Confirm on the card and order ${order.code} was placed${total ? ` (total ${total})` : ""}; the cart is now empty.`,
      },
    };
  },
});

export const b2cCheckoutTools: AgentTool[] = [getCheckoutOptions, setCheckoutDetails, placeOrder];
