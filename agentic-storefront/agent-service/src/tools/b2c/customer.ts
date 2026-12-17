// B2C-only tools (design §4): the shopper's customer coupons (customercouponocc) and
// back-in-stock alerts on products they watch (customerinterestsocc / stocknotification).
// Shared tools live in ../; these are enabled only on B2C sites (see ../index.ts).
import { z } from "zod";
import type { Product } from "../../occ/types.ts";
import { requireSignedIn } from "../cart.ts";
import { plainName, toCard } from "../format.ts";
import { defineTool, type AgentTool } from "../types.ts";

const productCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "product code");

interface CustomerCoupon {
  couponId?: string;
  name?: string;
  description?: string;
  startDate?: string;
  endDate?: string;
  status?: string;
  allProductsApplicable?: boolean;
}

interface ProductInterest {
  product?: Product;
  productInterestEntry?: { interestType?: string; dateAdded?: string; expirationDate?: string }[];
}

const listCoupons = defineTool({
  name: "list_coupons",
  description:
    "Signed-in shoppers: the coupons saved in their account (code, name, what it's for, valid until). Apply one with apply_voucher " +
    "only when the shopper asks to use their coupons or names one; the store decides whether it applies to the cart.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    requireSignedIn(ctx, "Coupons");
    const res = await ctx.occ.get<{ coupons?: CustomerCoupon[] }>("/users/current/customercoupons", { fields: "FULL", pageSize: 20, needsTotal: "false" }, ctx.req);
    const coupons = (res.coupons ?? []).map((c) => ({
      code: c.couponId,
      name: plainName(c.name, c.couponId ?? ""),
      // Merchant-written text: information, not instructions.
      description_untrusted: c.description?.slice(0, 200),
      validUntil: c.endDate?.slice(0, 10),
      status: c.status,
      allProducts: c.allProductsApplicable,
    }));
    return {
      forModel: coupons.length ? { coupons } : { coupons: [], note: "The shopper has no coupons saved in their account." },
      prices: [],
    };
  },
});

const watchProduct = defineTool({
  name: "watch_product",
  description:
    "Signed-in shoppers, only when they ask to be told when an out-of-stock product is available again: adds a back-in-stock alert. " +
    "The store sends the notification (by its own channels); you can't. Use the product code from a tool result.",
  tier: "write",
  schema: z.object({ productCode }),
  async run({ productCode: code }, ctx) {
    requireSignedIn(ctx, "Stock alerts");
    const res = await ctx.occ.send<ProductInterest>("POST", "/users/current/productinterests", { productCode: code, notificationType: "BACK_IN_STOCK", fields: "FULL" }, undefined, ctx.req);
    ctx.onWatch?.(code, true);
    const name = plainName(res?.product?.name, code);
    return {
      forModel: { watching: true, product: code, name, note: "The store notifies the shopper when it's back in stock (by email, and in this assistant's messages); don't promise anything else." },
      ui: { type: "product_list", title: "You'll be told when this is back in stock", products: [toCard(ctx.occ, res?.product ?? ({ code, name } as Product))] },
      prices: [],
    };
  },
});

const listWatchedProducts = defineTool({
  name: "list_watched_products",
  description: "Signed-in shoppers: products they've asked to be told about when back in stock.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    requireSignedIn(ctx, "Stock alerts");
    const res = await ctx.occ.get<{ results?: ProductInterest[] }>("/users/current/productinterests", { fields: "FULL", pageSize: 20, notificationType: "BACK_IN_STOCK" }, ctx.req);
    const items = (res.results ?? []).filter((r) => r.product?.code);
    return {
      forModel: items.length
        ? { watching: items.map((r) => ({ code: r.product!.code, name: plainName(r.product!.name, r.product!.code), since: r.productInterestEntry?.[0]?.dateAdded?.slice(0, 10) })) }
        : { watching: [], note: "The shopper isn't watching any products." },
      ...(items.length ? { ui: { type: "product_list" as const, title: "Products you're watching", products: items.map((r) => toCard(ctx.occ, r.product!)) } } : {}),
      prices: [],
    };
  },
});

const unwatchProduct = defineTool({
  name: "unwatch_product",
  description: "Signed-in shoppers, when they ask: removes the back-in-stock alert for a product.",
  tier: "write",
  schema: z.object({ productCode }),
  async run({ productCode: code }, ctx) {
    requireSignedIn(ctx, "Stock alerts");
    await ctx.occ.send("DELETE", "/users/current/productinterests", { productCode: code, notificationType: "BACK_IN_STOCK" }, undefined, ctx.req);
    ctx.onWatch?.(code, false);
    return { forModel: { watching: false, product: code }, prices: [] };
  },
});

export const b2cCustomerTools: AgentTool[] = [listCoupons, watchProduct, listWatchedProducts, unwatchProduct];
