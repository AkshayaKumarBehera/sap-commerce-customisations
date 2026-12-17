// Live check of the signed-in cart tools against the local Commerce server, as
// the test shopper in eval/test-shopper.local.json. Run: npx tsx eval/live-signed-in.ts
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { OccClient } from "../src/occ/client.ts";
import { cartTools } from "../src/tools/cart.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { CartState, ToolContext } from "../src/tools/types.ts";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const shopper = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8")) as {
  clientId: string; clientSecret: string; uid: string; password: string;
};
const cfg = loadConfig();
const occ = new OccClient(cfg);

async function passwordToken(): Promise<string> {
  const res = await fetch(new URL("/authorizationserver/oauth/token", cfg.occBaseUrl), {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: shopper.clientId, client_secret: shopper.clientSecret, username: shopper.uid, password: shopper.password }),
  });
  if (!res.ok) throw new Error(`token ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

const registry = new ToolRegistry(cartTools);
const cart: CartState = {};
const ctx: ToolContext = { occ, req: {}, cart, sessionId: "live-1b", limits: { maxQtyPerLine: cfg.maxQtyPerLine, maxCartValue: cfg.maxCartValue } };
let n = 0;
async function call(name: string, input: unknown) {
  const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
  const out = exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content));
  const brief = exec.result.is_error ? `ERROR ${out}` : JSON.stringify({ ...out, cart: out.cart ? { units: out.cart.units, entries: out.cart.entries?.map((e: { code: string; quantity: number }) => `${e.code}x${e.quantity}`), subtotal: out.cart.subtotal, discounts: out.cart.discounts, total: out.cart.total, vouchers: out.cart.vouchers } : undefined });
  console.log(`${name} ${JSON.stringify(input)}\n  -> ${brief.slice(0, 400)}${exec.output?.cartChanged ? `\n  cartChanged ${JSON.stringify(exec.output.cartChanged)}` : ""}`);
  return out;
}

const step = process.argv[2] ?? "all";
const token = await passwordToken();
console.log(`token ok for ${shopper.uid}; ref ${JSON.stringify(cart.ref)}`);

if (step === "cleanup") {
  // Restore every saved cart and empty it, then empty the active cart.
  ctx.req = { accessToken: token };
  const list = await call("list_saved_carts", {});
  for (const c of list.savedCarts ?? []) {
    await call("restore_saved_cart", { code: c.code });
    const v = await call("view_cart", {});
    for (const e of [...(v.entries ?? [])].reverse()) await call("update_cart_entry", { entryNumber: e.entryNumber, quantity: 0 });
  }
  const v = await call("view_cart", {});
  for (const e of [...(v.entries ?? [])].reverse()) await call("update_cart_entry", { entryNumber: e.entryNumber, quantity: 0 });
  process.exit(0);
}

if (step === "voucher") {
  // A real sample-data coupon (electronicsstore promotions.impex). Applying doesn't redeem it; only an order does.
  ctx.req = { accessToken: token };
  await call("add_to_cart", { code: "1382080" });
  const code = process.argv[3] ?? "SUMMER69";
  await call("apply_voucher", { code });
  await call("view_cart", {});
  await call("remove_voucher", { code });
  const v = await call("view_cart", {});
  for (const e of [...(v.entries ?? [])].reverse()) await call("update_cart_entry", { entryNumber: e.entryNumber, quantity: 0 });
  process.exit(0);
}

// 1. As a guest: add to an anonymous cart.
await call("add_to_cart", { code: "3429337", quantity: 2 });
// 2. Sign in: the guest cart merges into the account cart.
ctx.req = { accessToken: token };
await call("view_cart", {});
await call("add_to_cart", { code: "1382080" });
// 3. Vouchers: a made-up code is refused.
await call("apply_voucher", { code: "NOTAREALCODE" });
// 4. Saved carts.
const saved = await call("save_cart", { name: "Phase 1b live check" });
await call("view_cart", {});
const list = await call("list_saved_carts", {});
const code = saved.saved?.code ?? list.savedCarts?.[0]?.code;
if (code) await call("restore_saved_cart", { code });
// 5. Clean up: empty the cart.
const view = await call("view_cart", {});
for (const e of [...(view.entries ?? [])].reverse()) await call("update_cart_entry", { entryNumber: e.entryNumber, quantity: 0 });
console.log(`done (${step})`);
