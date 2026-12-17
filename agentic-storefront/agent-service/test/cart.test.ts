import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { cartTools } from "../src/tools/cart.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ToolContext } from "../src/tools/types.ts";
import { defineTool } from "../src/tools/types.ts";
import { z } from "zod";
import { lastToolResults } from "./fake-anthropic.ts";
import { startApp, testConfig } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
});
after(() => occ.close());

function harness(opts: { maxCartValue?: number; token?: string } = {}) {
  const audit: AuditEntry[] = [];
  const registry = new ToolRegistry(cartTools, (e) => audit.push(e));
  const cart: CartState = {};
  const ctx: ToolContext = {
    occ: client,
    req: opts.token ? { accessToken: opts.token } : {},
    cart,
    sessionId: "s1",
    limits: { maxQtyPerLine: 20, maxCartValue: opts.maxCartValue ?? 5000 },
  };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, forModel: exec.result.is_error ? exec.result.content : JSON.parse(String(exec.result.content)) };
  };
  return { call, cart, audit };
}

const cartPosts = () => occ.requests.filter((r) => r.pathname.endsWith("/users/anonymous/carts")).length;

describe("cart tools", () => {
  it("creates one anonymous cart on the first add and reuses it", async () => {
    const { call, cart } = harness();
    const before = cartPosts();
    const first = await call("add_to_cart", { code: "1382080" });
    assert.equal(first.forModel.added.added, 1);
    assert.equal(first.forModel.cart.total, "$554.88");
    assert.deepEqual(first.forModel.cart.appliedPromotions, ["Buy over $200.00 get $20.00 discount on cart"]);
    const ui = first.exec.output?.ui;
    assert.equal(ui?.type, "cart");
    assert.equal(ui?.type === "cart" && ui.entries[0]?.changed, true);
    assert.deepEqual(first.exec.output?.cartChanged, { userId: "anonymous", cartId: cart.ref!.cartId, totalUnits: 1 });
    // The guard accepts line/cart totals and figures in promotion texts.
    for (const n of [574.88, 554.88, 20, 200]) assert.ok(first.exec.output?.prices.includes(n), String(n));

    const second = await call("add_to_cart", { code: "1382080", quantity: 2 });
    assert.equal(second.forModel.cart.entries[0].quantity, 3);
    assert.equal(cartPosts() - before, 1);
  });

  it("creates only one cart when two adds run at once", async () => {
    const { call } = harness();
    const before = cartPosts();
    await Promise.all([call("add_to_cart", { code: "1382080" }), call("add_to_cart", { code: "1981415" })]);
    assert.equal(cartPosts() - before, 1);
  });

  it("reports partial adds when stock runs out", async () => {
    const { call } = harness();
    const r = await call("add_to_cart", { code: "1934793", quantity: 5 }); // stock 3
    assert.equal(r.forModel.added.added, 3);
    assert.match(r.forModel.note, /Only 3 of 5/);
    const none = await call("add_to_cart", { code: "2934297" }); // out of stock
    assert.equal(none.forModel.added.added, 0);
    assert.match(none.forModel.note, /Nothing was added/);
  });

  it("refuses quantities over the per-line cap and carts over the value cap, before writing", async () => {
    const { call, audit } = harness({ maxCartValue: 500 });
    const writes = occ.requests.length;
    const qty = await call("add_to_cart", { code: "1981415", quantity: 21 });
    assert.equal(qty.exec.result.is_error, true);
    assert.match(String(qty.forModel), /at most 20/);
    const value = await call("add_to_cart", { code: "1382080" });
    assert.equal(value.exec.result.is_error, true);
    assert.match(String(value.forModel), /limit of 500\.00 USD/);
    assert.ok(value.exec.output?.prices.includes(500), "the cap can be quoted");
    assert.ok(!occ.requests.slice(writes).some((r) => r.pathname.includes("/entries")), "no entry was written");
    assert.deepEqual(audit.map((a) => a.outcome), ["error", "error"]);
  });

  it("changes and removes lines by entryNumber", async () => {
    const { call } = harness();
    await call("add_to_cart", { code: "1981415", quantity: 2 });
    const up = await call("update_cart_entry", { entryNumber: 0, quantity: 4 });
    assert.equal(up.forModel.changed.now, 4);
    const gone = await call("update_cart_entry", { entryNumber: 0, quantity: 0 });
    assert.deepEqual(gone.forModel.cart.entries, []);
    const missing = await call("update_cart_entry", { entryNumber: 7, quantity: 1 });
    assert.equal(missing.exec.result.is_error, true);
    assert.match(String(missing.forModel), /no cart line 7/);
  });

  it("views an empty cart without creating one", async () => {
    const { call, cart } = harness();
    const r = await call("view_cart", {});
    assert.equal(r.forModel.empty, true);
    assert.equal(cart.ref, undefined);
  });

  it("starts a new cart when the adopted one no longer exists", async () => {
    const { call, cart } = harness();
    cart.ref = { userId: "anonymous", cartId: "11111111-1111-4111-8111-111111111111" };
    const r = await call("add_to_cart", { code: "1981415" });
    assert.equal(r.forModel.added.added, 1);
    assert.notEqual(cart.ref.cartId, "11111111-1111-4111-8111-111111111111");
  });

  it("audits write calls only", async () => {
    const { call, audit } = harness();
    await call("view_cart", {});
    await call("add_to_cart", { code: "1981415" });
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.tool, "add_to_cart");
    assert.equal(audit[0]!.tier, "write");
    assert.equal(audit[0]!.sessionId, "s1");
    assert.equal(audit[0]!.outcome, "ok");
    assert.ok(audit[0]!.cartId);
  });

  it("refuses to register commit-tier tools", () => {
    const placeOrder = defineTool({ name: "place_order", description: "x", tier: "commit", schema: z.object({}), run: async () => ({ forModel: {}, prices: [] }) });
    assert.throws(() => new ToolRegistry([placeOrder]), /confirmation gate/);
  });
});

describe("cart over /api/chat", () => {
  it("emits cart_changed, keeps the cart across turns and adopts the storefront's cart id", async () => {
    const audit: AuditEntry[] = [];
    const app = await startApp(
      occ,
      (params, call) =>
        call % 2 === 0
          ? { tools: [{ name: "add_to_cart", input: { code: "1981415" } }, { name: "add_to_cart", input: { code: "1981415" } }] }
          : { text: `Added. ${lastToolResults(params).length} results` },
      {},
      0,
      [...catalogTools, ...cartTools],
      (e) => audit.push(e),
    );
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`${app.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return (await res.text())
        .split("\n\n")
        .filter((f) => f.startsWith("data: "))
        .map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown });
    };
    try {
      const first = await post({ message: "add two BP-511A" });
      const changes = first.filter((e) => e.type === "cart_changed");
      // Two writes in one step run in order on one cart: units 1 then 2.
      assert.deepEqual(changes.map((e) => e.totalUnits), [1, 2]);
      const cartId = changes[0]!.cartId as string;
      assert.equal(changes[1]!.cartId, cartId);
      assert.equal(first.filter((e) => e.type === "ui" && (e.block as { type: string }).type === "cart").length, 2);

      // A new conversation handed the same cart id keeps adding to that cart.
      const second = await post({ message: "two more", cartId });
      const later = second.filter((e) => e.type === "cart_changed");
      assert.deepEqual(later.map((e) => [e.cartId, e.totalUnits]), [[cartId, 3], [cartId, 4]]);
      assert.equal(audit.length, 4);
    } finally {
      await app.close();
    }
  });
});
