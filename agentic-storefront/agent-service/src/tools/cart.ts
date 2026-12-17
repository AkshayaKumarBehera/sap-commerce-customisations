// Cart tools (design §4, W tier) on standard OCC carts.
// Anonymous shoppers get an anonymous cart (guid), created on the first add; a
// storefront can hand its guid to the panel so the agent adds to the cart the
// shopper already has. Signed-in shoppers work on their own cart under
// users/current, called with their token, so OCC's own authorisation applies.
// When a shopper signs in mid-conversation, the anonymous cart is merged into
// theirs (the standard oldCartId flow). Vouchers and saved carts need a
// signed-in shopper. Checkout (C tier) needs the Phase 2 confirmation gate.
import { z } from "zod";
import { extractAmounts } from "../agent/guard.ts";
import { OccError } from "../occ/client.ts";
import type { Cart, CartModification, Product } from "../occ/types.ts";
import { plainName, toCard } from "./format.ts";
import { defineTool, type AgentTool, type CartRef, type ToolContext, type ToolResult, type UiBlock } from "./types.ts";

const CART_FIELDS =
  "code,guid,totalItems,totalUnitCount,entries(entryNumber,quantity,basePrice(FULL),totalPrice(FULL),product(code,name,images(DEFAULT),stock(FULL),price(FULL))),subTotal(FULL),totalDiscounts(FULL),totalPrice(FULL),totalTax(FULL),appliedOrderPromotions(description),potentialOrderPromotions(description),appliedProductPromotions(description),appliedVouchers(code,voucherCode,name,description,valueFormatted,valueString,appliedValue(FULL))";

const productCode = z.string().min(1).max(64).regex(/^[\w.-]+$/, "product code");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A tool-level refusal the model should relay, as opposed to a backend failure. `amounts` may be quoted to the shopper. */
export class CartRuleError extends Error {
  constructor(
    message: string,
    readonly amounts: number[] = [],
  ) {
    super(message);
  }
}

export function cartPath(ref: CartRef): string {
  return `/users/${ref.userId}/carts/${encodeURIComponent(ref.cartId)}`;
}

export const signedIn = (ctx: ToolContext) => Boolean(ctx.req.accessToken);

export function requireSignedIn(ctx: ToolContext, what: string): void {
  if (!signedIn(ctx)) throw new CartRuleError(`${what} need the shopper to be signed in. Ask them to sign in to their account and then try again; anything already in the cart is kept.`);
}

export function state(ctx: ToolContext) {
  if (!ctx.cart) throw new Error("cart tools need a session cart state");
  return ctx.cart;
}

async function loadCart(ctx: ToolContext, ref: CartRef): Promise<Cart> {
  return ctx.occ.get<Cart>(cartPath(ref), { fields: CART_FIELDS }, ctx.req);
}

const isMissingCart = (err: unknown) =>
  err instanceof OccError && (err.status === 404 || /CartError|cart not found|UnknownIdentifier|No cart created/i.test(err.body));

/** The OCC error message, for relaying a refusal (voucher not valid, cart can't be saved). */
export function occMessage(err: unknown): string | undefined {
  if (!(err instanceof OccError)) return undefined;
  try {
    const m = (JSON.parse(err.body) as { errors?: { message?: string }[] }).errors?.[0]?.message;
    return m?.slice(0, 200);
  } catch {
    return undefined;
  }
}

async function tryLoad(ctx: ToolContext, ref: CartRef): Promise<Cart | undefined> {
  try {
    return await loadCart(ctx, ref);
  } catch (err) {
    if (!isMissingCart(err)) throw err;
    return undefined;
  }
}

export interface CurrentCart {
  ref: CartRef;
  cart: Cart;
  /** An anonymous cart was merged into the signed-in shopper's cart on this call. */
  merged?: boolean;
}

/**
 * The signed-in shopper's cart. If the conversation started anonymously, the
 * anonymous cart is merged into theirs first (the storefront does the same on
 * login). Runs through `creating` so parallel tool calls resolve one cart.
 */
async function userCart(ctx: ToolContext, create: boolean): Promise<CurrentCart | undefined> {
  const s = state(ctx);
  if (s.creating) await s.creating.catch(() => undefined);
  let merged = false;
  const run = async (): Promise<CartRef | undefined> => {
    if (s.ref?.userId === "current") {
      if (await tryLoad(ctx, s.ref)) return s.ref;
      s.ref = undefined; // saved, ordered or gone: fall back to the shopper's current cart
    }
    const anon = s.ref?.userId === "anonymous" ? s.ref : undefined;
    const mine = await tryLoad(ctx, { userId: "current", cartId: "current" });
    if (anon) {
      const anonCart = await ctx.occ.get<Cart>(cartPath(anon), { fields: "guid,totalUnitCount" }, { ...ctx.req, accessToken: undefined }).catch(() => undefined);
      if (anonCart && (anonCart.totalUnitCount ?? 0) > 0) {
        const params: Record<string, string> = { oldCartId: anon.cartId, fields: "code,guid" };
        if (mine?.guid) params.toMergeCartGuid = mine.guid;
        const c = await ctx.occ.send<Cart>("POST", "/users/current/carts", params, undefined, ctx.req);
        if (c?.code) {
          merged = true;
          return { userId: "current", cartId: c.code };
        }
      }
    }
    if (mine?.code) return { userId: "current", cartId: mine.code };
    if (!create) return undefined;
    const c = await ctx.occ.send<Cart>("POST", "/users/current/carts", { fields: "code,guid" }, undefined, ctx.req);
    if (!c?.code) throw new Error("OCC created a cart without a code");
    return { userId: "current", cartId: c.code };
  };
  const p = run().finally(() => {
    s.creating = undefined;
  });
  s.creating = p.then((r) => r ?? Promise.reject(new Error("no cart")));
  s.creating.catch(() => undefined);
  const ref = await p;
  if (!ref) {
    if (s.ref?.userId === "anonymous") s.ref = undefined; // empty or expired guest cart: nothing to keep
    return undefined;
  }
  s.ref = ref;
  return { ref, cart: await loadCart(ctx, ref), ...(merged ? { merged } : {}) };
}

/** The session's cart, or undefined when there is none yet (or it expired). */
export async function currentCart(ctx: ToolContext): Promise<CurrentCart | undefined> {
  const s = state(ctx);
  if (signedIn(ctx)) return userCart(ctx, false);
  // Signed out since the last call: the account cart isn't reachable without the token.
  if (s.ref?.userId === "current") s.ref = undefined;
  const ref = s.ref ?? (s.creating ? await s.creating.catch(() => undefined) : undefined);
  if (!ref) return undefined;
  const cart = await tryLoad(ctx, ref);
  if (cart) return { ref, cart };
  console.warn(`[cart] cart ${ref.cartId} is gone; a new one is created on the next add`);
  s.ref = undefined;
  return undefined;
}

async function getOrCreateCart(ctx: ToolContext): Promise<CurrentCart> {
  if (signedIn(ctx)) return (await userCart(ctx, true))!;
  const existing = await currentCart(ctx);
  if (existing) return existing;
  const s = state(ctx);
  s.creating ??= ctx.occ
    .send<Cart>("POST", "/users/anonymous/carts", { fields: "guid,code" }, undefined, ctx.req)
    .then((c) => {
      if (!c?.guid) throw new Error("OCC created a cart without a guid");
      return { userId: "anonymous" as const, cartId: c.guid };
    })
    .finally(() => {
      s.creating = undefined;
    });
  const ref = await s.creating;
  s.ref = ref;
  return { ref, cart: await loadCart(ctx, ref) };
}

/** Every amount the model may quote: line and cart totals, plus figures inside promotion texts. */
export function cartPrices(cart: Cart): number[] {
  const out: number[] = [];
  for (const e of cart.entries ?? []) for (const p of [e.basePrice, e.totalPrice]) if (p?.value !== undefined) out.push(p.value);
  for (const p of [cart.subTotal, cart.totalDiscounts, cart.totalPrice, cart.totalTax]) if (p?.value !== undefined) out.push(p.value);
  for (const promo of promotions(cart)) out.push(...extractAmounts(promo));
  for (const v of cart.appliedVouchers ?? []) {
    if (v.appliedValue?.value !== undefined) out.push(v.appliedValue.value);
    for (const t of [v.valueFormatted, v.valueString, v.description, v.name]) if (t) out.push(...extractAmounts(t));
  }
  return out;
}

function promotions(cart: Cart): string[] {
  return [...(cart.appliedOrderPromotions ?? []), ...(cart.appliedProductPromotions ?? []), ...(cart.potentialOrderPromotions ?? [])].flatMap(
    (p) => p.description ?? [],
  );
}

const units = (cart: Cart) => cart.totalUnitCount ?? (cart.entries ?? []).reduce((n, e) => n + (e.quantity ?? 0), 0);

export function cartForModel(cart: Cart) {
  return {
    entries: (cart.entries ?? []).map((e) => ({
      entryNumber: e.entryNumber,
      code: e.product?.code,
      name: plainName(e.product?.name, e.product?.code ?? ""),
      quantity: e.quantity,
      unitPrice: e.basePrice?.formattedValue,
      lineTotal: e.totalPrice?.formattedValue,
    })),
    units: units(cart),
    subtotal: cart.subTotal?.formattedValue,
    discounts: cart.totalDiscounts?.value ? cart.totalDiscounts.formattedValue : undefined,
    total: cart.totalPrice?.formattedValue,
    appliedPromotions: [...(cart.appliedOrderPromotions ?? []), ...(cart.appliedProductPromotions ?? [])].flatMap((p) => p.description ?? []),
    potentialPromotions: (cart.potentialOrderPromotions ?? []).flatMap((p) => p.description ?? []),
    vouchers: voucherLines(cart),
  };
}

function voucherLines(cart: Cart): string[] {
  return (cart.appliedVouchers ?? []).map((v) => {
    const code = v.voucherCode ?? v.code ?? "";
    const value = v.appliedValue?.formattedValue ?? v.valueFormatted ?? v.valueString;
    return [`Voucher ${code}`, v.name, value ? `(${value})` : ""].filter(Boolean).join(" ");
  });
}

export function cartBlock(ctx: ToolContext, cart: Cart, title: string, changed: Set<number> = new Set()): UiBlock {
  return {
    type: "cart",
    title,
    entries: (cart.entries ?? []).map((e) => ({
      entryNumber: e.entryNumber ?? 0,
      product: toCard(ctx.occ, (e.product ?? { code: "" }) as Product),
      quantity: e.quantity ?? 0,
      unitPrice: e.basePrice?.formattedValue,
      total: e.totalPrice?.formattedValue,
      ...(changed.has(e.entryNumber ?? -1) ? { changed: true } : {}),
    })),
    subtotal: cart.subTotal?.formattedValue,
    ...(cart.totalDiscounts?.value ? { discounts: cart.totalDiscounts.formattedValue } : {}),
    total: cart.totalPrice?.formattedValue,
    promotions: [
      ...[...(cart.appliedOrderPromotions ?? []), ...(cart.appliedProductPromotions ?? [])].flatMap((p) => p.description ?? []),
      ...voucherLines(cart),
    ],
    potentialPromotions: (cart.potentialOrderPromotions ?? []).flatMap((p) => p.description ?? []),
  };
}

function changedResult(ctx: ToolContext, ref: CartRef, cart: Cart, forModel: Record<string, unknown>, title: string, changed: Set<number>): ToolResult {
  return {
    forModel: { ...forModel, cart: cartForModel(cart) },
    ui: cartBlock(ctx, cart, title, changed),
    prices: cartPrices(cart),
    cartChanged: { ...ref, totalUnits: units(cart) },
  };
}

/** Refuses a change that would take the cart over the value cap (design §5). */
function checkValueCap(ctx: ToolContext, cart: Cart, extra: number): void {
  const cap = ctx.limits?.maxCartValue;
  if (cap === undefined || extra <= 0) return;
  const now = cart.subTotal?.value ?? 0;
  if (now + extra > cap) {
    throw new CartRuleError(
      `This would take the cart over the assistant's limit of ${cap.toFixed(2)} ${ctx.occ.currency} (cart subtotal now ${cart.subTotal?.formattedValue ?? "0"}). Tell the shopper to add it from the storefront instead.`,
      [cap, now],
    );
  }
}

function checkQty(ctx: ToolContext, qty: number): void {
  const max = ctx.limits?.maxQtyPerLine;
  if (max !== undefined && qty > max) {
    throw new CartRuleError(`The assistant can put at most ${max} of one product in the cart. Tell the shopper to change larger quantities in the storefront cart.`);
  }
}

const MERGED_NOTE = "The shopper signed in, so the items from their guest cart were moved into their account cart. Mention it in a few words.";

const viewCart = defineTool({
  name: "view_cart",
  description:
    "Show the shopper's current cart: lines with entryNumber, quantity and prices, subtotal, discounts, total, applied promotions " +
    "and promotions the cart could still qualify for. Shows the cart to the shopper.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    const current = await currentCart(ctx);
    if (!current || !(current.cart.entries ?? []).length) return { forModel: { empty: true, note: "The cart is empty." }, prices: [] };
    const { ref, cart, merged } = current;
    return {
      forModel: { ...cartForModel(cart), ...(merged ? { note: MERGED_NOTE } : {}) },
      ui: cartBlock(ctx, cart, "Your cart"),
      prices: cartPrices(cart),
      ...(merged ? { cartChanged: { ...ref, totalUnits: units(cart) } } : {}),
    };
  },
});

const addToCart = defineTool({
  name: "add_to_cart",
  description:
    "Add a product to the shopper's cart (creates the cart on first use). Only call this when the shopper asked to add or buy " +
    "this product. Use a product code from a tool result. Adding a product already in the cart increases its quantity. " +
    "Returns the updated cart and shows it to the shopper.",
  tier: "write",
  schema: z.object({
    code: productCode.describe("Product code from a tool result"),
    quantity: z.number().int().min(1).max(100).default(1),
  }),
  async run({ code, quantity }, ctx) {
    const { ref, cart, merged } = await getOrCreateCart(ctx);
    const existing = (cart.entries ?? []).find((e) => e.product?.code === code);
    checkQty(ctx, (existing?.quantity ?? 0) + quantity);
    const product = await ctx.occ.get<Product>(`/products/${encodeURIComponent(code)}`, { fields: "code,name,price(FULL),stock(FULL),purchasable" }, ctx.req);
    checkValueCap(ctx, cart, (product.price?.value ?? 0) * quantity);

    const fields = "statusCode,statusMessage,quantity,quantityAdded,entry(entryNumber)";
    // B2B channels refuse POST /users/{u}/carts/{c}/entries; b2bocc adds entries on the orgUsers path.
    const mod =
      ctx.siteChannel === "b2b" && ref.userId === "current"
        ? await ctx.occ.send<CartModification>("POST", `/orgUsers/current/carts/${encodeURIComponent(ref.cartId)}/entries`, { code, quantity, fields }, undefined, ctx.req)
        : await ctx.occ.send<CartModification>("POST", `${cartPath(ref)}/entries`, { fields }, { product: { code }, quantity }, ctx.req);
    const updated = await loadCart(ctx, ref);
    const added = mod?.quantityAdded ?? 0;
    const entryNumber = mod?.entry?.entryNumber ?? updated.entries?.find((e) => e.product?.code === code)?.entryNumber;
    const name = plainName(product.name, code);
    const note =
      added === 0
        ? `Nothing was added: ${mod?.statusCode ?? "no stock"}. Tell the shopper it can't be added right now.`
        : added < quantity
          ? `Only ${added} of ${quantity} could be added (${mod?.statusCode ?? "limited stock"}). Tell the shopper.`
          : undefined;
    return changedResult(
      ctx,
      ref,
      updated,
      { added: { code, name, requested: quantity, added, status: mod?.statusCode }, ...(note || merged ? { note: [note, merged ? MERGED_NOTE : ""].filter(Boolean).join(" ") } : {}) },
      added ? `Added ${added} × ${name}` : `Couldn't add ${name}`,
      new Set(entryNumber === undefined ? [] : [entryNumber]),
    );
  },
});

const updateCartEntry = defineTool({
  name: "update_cart_entry",
  description:
    "Change the quantity of a cart line, by entryNumber from view_cart or add_to_cart results. Quantity 0 removes the line. " +
    "Only call this when the shopper asked for the change. Returns the updated cart and shows it to the shopper.",
  tier: "write",
  schema: z.object({
    entryNumber: z.number().int().min(0).max(500),
    quantity: z.number().int().min(0).max(100),
  }),
  async run({ entryNumber, quantity }, ctx) {
    const current = await currentCart(ctx);
    const entry = current?.cart.entries?.find((e) => e.entryNumber === entryNumber);
    if (!current || !entry) throw new CartRuleError(`There is no cart line ${entryNumber}. Call view_cart to see the current lines.`);
    const { ref, cart } = current;
    checkQty(ctx, quantity);
    checkValueCap(ctx, cart, (entry.basePrice?.value ?? 0) * (quantity - (entry.quantity ?? 0)));

    const path = `${cartPath(ref)}/entries/${entryNumber}`;
    const mod =
      quantity === 0
        ? await ctx.occ.send<undefined>("DELETE", path, {}, undefined, ctx.req)
        : await ctx.occ.send<CartModification>("PATCH", path, { fields: "statusCode,quantity,quantityAdded" }, { quantity }, ctx.req);
    const updated = await loadCart(ctx, ref);
    const name = plainName(entry.product?.name, entry.product?.code ?? "");
    const now = updated.entries?.find((e) => e.product?.code === entry.product?.code)?.quantity ?? 0;
    return changedResult(
      ctx,
      ref,
      updated,
      {
        changed: { entryNumber, code: entry.product?.code, name, from: entry.quantity, requested: quantity, now, status: mod?.statusCode },
        ...(quantity > 0 && now < quantity ? { note: `Only ${now} could be set (${mod?.statusCode ?? "limited stock"}). Tell the shopper.` } : {}),
      },
      quantity === 0 ? `Removed ${name}` : `Updated ${name} to ${now}`,
      new Set(quantity === 0 ? [] : [entryNumber]),
    );
  },
});

const voucherCode = z.string().min(1).max(40).regex(/^[\w-]+$/, "voucher code");

const applyVoucher = defineTool({
  name: "apply_voucher",
  description:
    "Apply a voucher or coupon code to the shopper's cart. Signed-in shoppers only. Only use a code the shopper typed in this " +
    "conversation, exactly as typed; never guess or invent one. Returns the updated cart with the discount the store applied.",
  tier: "write",
  schema: z.object({ code: voucherCode.describe("The code exactly as the shopper typed it") }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Vouchers");
    const current = await currentCart(ctx);
    if (!current || !(current.cart.entries ?? []).length) throw new CartRuleError("The cart is empty, so there's nothing to apply a voucher to. Add products first.");
    try {
      await ctx.occ.send<undefined>("POST", `${cartPath(current.ref)}/vouchers`, { voucherId: code }, undefined, ctx.req);
    } catch (err) {
      if (!(err instanceof OccError) || err.status >= 500) throw err;
      throw new CartRuleError(`The store didn't accept voucher ${code}${occMessage(err) ? `: ${occMessage(err)}` : ""}. Tell the shopper; don't suggest other codes.`);
    }
    const updated = await loadCart(ctx, current.ref);
    return changedResult(ctx, current.ref, updated, { applied: code }, `Applied voucher ${code}`, new Set());
  },
});

const removeVoucher = defineTool({
  name: "remove_voucher",
  description: "Remove a voucher from the shopper's cart, by the code shown in the cart's vouchers. Only when the shopper asks.",
  tier: "write",
  schema: z.object({ code: voucherCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Vouchers");
    const current = await currentCart(ctx);
    if (!current) throw new CartRuleError("There is no cart yet.");
    // OCC answers 200 for a code that isn't applied, so check the cart first.
    const applied = (current.cart.appliedVouchers ?? []).flatMap((v) => [v.voucherCode, v.code]).filter(Boolean);
    if (!applied.some((c) => c!.toUpperCase() === code.toUpperCase())) {
      throw new CartRuleError(`Voucher ${code} isn't applied to this cart${applied.length ? ` (applied: ${[...new Set(applied)].join(", ")})` : ""}. Nothing was removed.`);
    }
    try {
      await ctx.occ.send<undefined>("DELETE", `${cartPath(current.ref)}/vouchers/${encodeURIComponent(code)}`, {}, undefined, ctx.req);
    } catch (err) {
      if (!(err instanceof OccError) || err.status >= 500) throw err;
      throw new CartRuleError(`Voucher ${code} couldn't be removed${occMessage(err) ? `: ${occMessage(err)}` : ""}. Call view_cart to see the applied vouchers.`);
    }
    const updated = await loadCart(ctx, current.ref);
    return changedResult(ctx, current.ref, updated, { removed: code }, `Removed voucher ${code}`, new Set());
  },
});

interface SaveCartResult {
  savedCartData?: Cart;
}

const SAVED_FIELDS = "code,name,description,saveTime,totalUnitCount,totalPrice(FULL)";

function savedForModel(c: Cart) {
  return { code: c.code, name: c.name, description: c.description && c.description !== "-" ? c.description : undefined, savedAt: c.saveTime, units: c.totalUnitCount, total: c.totalPrice?.formattedValue };
}

const saveCart = defineTool({
  name: "save_cart",
  description:
    "Save the shopper's current cart under a name, for later. Signed-in shoppers only, and only when they ask. The saved cart " +
    "leaves the active cart, so the shopper's cart is empty afterwards until they restore it or add something.",
  tier: "write",
  schema: z.object({ name: z.string().trim().min(1).max(60), description: z.string().trim().max(200).optional() }),
  async run({ name, description }, ctx) {
    requireSignedIn(ctx, "Saved carts");
    const current = await currentCart(ctx);
    if (!current || !(current.cart.entries ?? []).length) throw new CartRuleError("The cart is empty, so there's nothing to save.");
    const res = await ctx.occ.send<SaveCartResult>(
      "PATCH",
      `${cartPath(current.ref)}/save`,
      { saveCartName: name, ...(description ? { saveCartDescription: description } : {}), fields: `savedCartData(${SAVED_FIELDS})` },
      undefined,
      ctx.req,
    );
    state(ctx).ref = undefined; // the active cart is now the saved one; the next add starts a new cart
    const saved = res?.savedCartData ?? {};
    return {
      forModel: { saved: savedForModel(saved), note: "The active cart is now empty." },
      prices: saved.totalPrice?.value !== undefined ? [saved.totalPrice.value] : [],
      cartChanged: { userId: "current", cartId: current.ref.cartId, totalUnits: 0 },
    };
  },
});

const listSavedCarts = defineTool({
  name: "list_saved_carts",
  description: "List the signed-in shopper's saved carts: code, name, when saved, units and total.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    requireSignedIn(ctx, "Saved carts");
    const res = await ctx.occ.get<{ carts?: Cart[] }>("/users/current/carts", { savedCartsOnly: "true", fields: `carts(${SAVED_FIELDS})`, pageSize: "20" }, ctx.req);
    const carts = res.carts ?? [];
    return {
      forModel: carts.length ? { savedCarts: carts.map(savedForModel) } : { savedCarts: [], note: "The shopper has no saved carts." },
      prices: carts.flatMap((c) => (c.totalPrice?.value !== undefined ? [c.totalPrice.value] : [])),
    };
  },
});

const restoreSavedCart = defineTool({
  name: "restore_saved_cart",
  description:
    "Make one of the shopper's saved carts their active cart again, by code from list_saved_carts. Only when the shopper asks. " +
    "The cart that was active before stays in their account but is no longer the active one, so say so if it had items.",
  tier: "write",
  schema: z.object({ code: z.string().min(1).max(64).regex(/^[\w-]+$/, "cart code") }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Saved carts");
    const before = await currentCart(ctx);
    const ref: CartRef = { userId: "current", cartId: code };
    try {
      await ctx.occ.send<SaveCartResult>("PATCH", `${cartPath(ref)}/restoresavedcart`, { fields: "savedCartData(code)" }, undefined, ctx.req);
    } catch (err) {
      if (!(err instanceof OccError) || err.status >= 500) throw err;
      throw new CartRuleError(`Saved cart ${code} couldn't be restored${occMessage(err) ? `: ${occMessage(err)}` : ""}. Call list_saved_carts to see the shopper's saved carts.`);
    }
    state(ctx).ref = ref;
    const cart = await loadCart(ctx, ref);
    const hadItems = before && before.ref.cartId !== code && (before.cart.entries ?? []).length > 0;
    return changedResult(
      ctx,
      ref,
      cart,
      { restored: code, ...(hadItems ? { note: `The cart that was active before (${before.ref.cartId}, ${units(before.cart)} units) is still in the account but no longer active.` } : {}) },
      `Restored ${cart.name ?? "saved cart"}`,
      new Set(),
    );
  },
});

export const cartTools: AgentTool[] = [viewCart, addToCart, updateCartEntry, applyVoucher, removeVoucher, saveCart, listSavedCarts, restoreSavedCart];

/** Cart contents as code → quantity, for eval checks. */
export async function cartSnapshot(ctx: ToolContext): Promise<Record<string, number>> {
  const current = await currentCart(ctx);
  return Object.fromEntries((current?.cart.entries ?? []).map((e) => [e.product?.code ?? "?", e.quantity ?? 0]));
}

/**
 * Adopt the anonymous cart the storefront already has (UI → agent sync).
 * Only guids are adopted, and never over a signed-in cart: a signed-in
 * shopper's cart is always resolved from OCC with their token, so a cart id
 * from the client can't point the agent at someone else's cart.
 */
export function adoptCart(s: ToolContext["cart"], cartId: string | undefined): void {
  if (!s || !cartId || !UUID.test(cartId) || s.ref?.userId === "current" || s.ref?.cartId === cartId) return;
  s.ref = { userId: "anonymous", cartId };
}
