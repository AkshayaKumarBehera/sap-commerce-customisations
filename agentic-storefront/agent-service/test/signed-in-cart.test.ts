import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { adoptCart, cartTools } from "../src/tools/cart.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ToolContext } from "../src/tools/types.ts";
import { chat, startApp, testConfig } from "./helpers.ts";
import { startMockOcc, VOUCHER, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
});
after(() => occ.close());

function harness(token?: string) {
  const audit: AuditEntry[] = [];
  const registry = new ToolRegistry(cartTools, (e) => audit.push(e));
  const cart: CartState = {};
  const ctx: ToolContext = { occ: client, req: token ? { accessToken: token } : {}, cart, sessionId: "s1", limits: { maxQtyPerLine: 20, maxCartValue: 5000 } };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
  return { call, cart, ctx, audit };
}

const refOf = (c: CartState) => c.ref;

describe("signed-in carts", () => {
  it("adds to the shopper's own cart under users/current, and finds it again in a new conversation", async () => {
    const a = harness("shopper-c");
    const r = await a.call("add_to_cart", { code: "1981415" });
    assert.equal(r.error, false);
    assert.equal(a.cart.ref?.userId, "current");
    assert.deepEqual(r.exec.output?.cartChanged, { userId: "current", cartId: a.cart.ref!.cartId, totalUnits: 1 });

    const b = harness("shopper-c");
    const view = await b.call("view_cart", {});
    assert.equal(view.forModel.units, 1);
    assert.equal(b.cart.ref?.cartId, a.cart.ref!.cartId);
  });

  it("views an empty account cart without creating one", async () => {
    const before = occ.requests.filter((u) => u.pathname.endsWith("/users/current/carts")).length;
    const r = await harness("shopper-f").call("view_cart", {});
    assert.equal(r.forModel.empty, true);
    assert.equal(occ.requests.filter((u) => u.pathname.endsWith("/users/current/carts")).length, before);
  });

  it("merges the guest cart into the shopper's cart when they sign in", async () => {
    const h = harness();
    await h.call("add_to_cart", { code: "1981415", quantity: 2 });
    const guest = h.cart.ref!;
    assert.equal(guest.userId, "anonymous");
    // Shopper d already has a cart with one of the same item.
    await harness("shopper-d").call("add_to_cart", { code: "1981415" });

    h.ctx.req = { accessToken: "shopper-d" };
    const view = await h.call("view_cart", {});
    assert.equal(h.cart.ref?.userId, "current");
    assert.equal(view.forModel.units, 3);
    assert.match(view.forModel.note, /guest cart/);
    assert.equal(view.exec.output?.cartChanged?.userId, "current");
    const merge = occ.requests.findLast((u) => u.pathname.endsWith("/users/current/carts") && u.searchParams.has("oldCartId"));
    assert.equal(merge?.searchParams.get("oldCartId"), guest.cartId);
    assert.ok(merge?.searchParams.get("toMergeCartGuid"));

    // Next call doesn't merge again.
    const again = await h.call("view_cart", {});
    assert.equal(again.forModel.note, undefined);
  });

  it("stops using the account cart after sign-out", async () => {
    const h = harness("shopper-e");
    await h.call("add_to_cart", { code: "1981415" });
    h.ctx.req = {};
    const view = await h.call("view_cart", {});
    assert.equal(view.forModel.empty, true);
    assert.ok(!h.cart.ref);
  });

  it("applies and removes vouchers for signed-in shoppers only", async () => {
    const guest = harness();
    await guest.call("add_to_cart", { code: "1981415" });
    const refused = await guest.call("apply_voucher", { code: VOUCHER });
    assert.equal(refused.error, true);
    assert.match(refused.forModel, /signed in/);

    const h = harness("shopper-a");
    const empty = await h.call("apply_voucher", { code: VOUCHER });
    assert.equal(empty.error, true);
    assert.match(empty.forModel, /empty/);

    await h.call("add_to_cart", { code: "1382080" });
    const bad = await h.call("apply_voucher", { code: "FREEMONEY" });
    assert.equal(bad.error, true);
    assert.match(bad.forModel, /didn't accept voucher FREEMONEY: coupon.invalid.code.provided/);

    const ok = await h.call("apply_voucher", { code: VOUCHER });
    assert.equal(ok.error, false);
    assert.equal(ok.forModel.cart.discounts, "$30.00");
    assert.equal(ok.forModel.cart.total, "$544.88");
    assert.deepEqual(ok.forModel.cart.vouchers, ["Voucher SAVE10 Ten off ($10.00)"]);
    assert.ok(ok.exec.output?.prices.includes(10));
    assert.ok(ok.exec.output?.ui?.type === "cart" && ok.exec.output.ui.promotions.includes("Voucher SAVE10 Ten off ($10.00)"));

    const removed = await h.call("remove_voucher", { code: VOUCHER });
    assert.equal(removed.forModel.cart.discounts, "$20.00");
    assert.equal((await h.call("remove_voucher", { code: VOUCHER })).error, true);
  });

  it("saves, lists and restores carts", async () => {
    const h = harness("shopper-b");
    assert.equal((await h.call("save_cart", { name: "x" })).error, true, "empty cart can't be saved");
    await h.call("add_to_cart", { code: "1382080" });
    const saved = await h.call("save_cart", { name: "Birthday gift", description: "for Sam" });
    assert.equal(saved.forModel.saved.name, "Birthday gift");
    assert.equal(saved.exec.output?.cartChanged?.totalUnits, 0);
    assert.ok(!h.cart.ref);
    assert.equal((await h.call("view_cart", {})).forModel.empty, true);

    await h.call("add_to_cart", { code: "1981415" });
    const list = await h.call("list_saved_carts", {});
    assert.deepEqual(list.forModel.savedCarts.map((c: { name: string }) => c.name), ["Birthday gift"]);
    const code = list.forModel.savedCarts[0].code;

    const restored = await h.call("restore_saved_cart", { code });
    assert.equal(restored.error, false);
    assert.equal(refOf(h.cart)?.cartId, code);
    assert.deepEqual(restored.forModel.cart.entries.map((e: { code: string }) => e.code), ["1382080"]);
    assert.match(restored.forModel.note, /still in the account/);
    assert.equal((await h.call("list_saved_carts", {})).forModel.savedCarts.length, 0);
    assert.equal((await h.call("restore_saved_cart", { code: "99999999" })).error, true);

    const guest = await harness().call("list_saved_carts", {});
    assert.equal(guest.error, true);
  });

  it("adopts only guest cart guids, never over an account cart", () => {
    const s: CartState = {};
    adoptCart(s, "00001234");
    assert.ok(!s.ref);
    adoptCart(s, "00000000-0000-4000-8000-000000000001");
    assert.equal(refOf(s)?.userId, "anonymous");
    s.ref = { userId: "current", cartId: "00000042" };
    adoptCart(s, "00000000-0000-4000-8000-000000000002");
    assert.equal(s.ref.cartId, "00000042");
  });
});

describe("sessions and signed-in shoppers", () => {
  it("keeps the conversation on sign-in, and starts a new one on sign-out or another account", async () => {
    const app = await startApp(occ, () => ({ text: "Hi." }), {}, 0, [...catalogTools, ...cartTools]);
    const sid = async (r: Awaited<ReturnType<typeof chat>>) => r.events.find((e) => e.type === "session")!.sessionId as string;
    try {
      const s1 = await sid(await chat(app.url, "hello"));
      const s2 = await sid(await chat(app.url, "signed in now", s1, "shopper-a"));
      assert.equal(s2, s1, "sign-in keeps the conversation");
      const s3 = await sid(await chat(app.url, "still me", s2, "shopper-a"));
      assert.equal(s3, s1);
      const s4 = await sid(await chat(app.url, "other account", s3, "shopper-b"));
      assert.notEqual(s4, s1, "another account gets a new conversation");
      const s5 = await sid(await chat(app.url, "signed out", s4));
      assert.notEqual(s5, s4, "sign-out gets a new conversation");
    } finally {
      await app.close();
    }
  });
});

describe("Commerce audit (POST /agent/audit)", () => {
  it("writes write-tier calls as AgentActionAudit rows with a trusted-client token and the shopper's uid", async () => {
    const { occAudit } = await import("../src/tools/audit.ts");
    const before = occ.audits.length;
    const app = await startApp(
      occ,
      (_p, call) => (call === 0 ? { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] } : { text: "Added." }),
      {},
      0,
      [...catalogTools, ...cartTools],
      occAudit(client, "agent_service", "test-secret"),
    );
    try {
      await chat(app.url, "add a BP-511A", undefined, "shopper-a");
      for (let i = 0; i < 50 && occ.audits.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      const row = occ.audits.at(-1)!;
      assert.equal(occ.audits.length, before + 1);
      assert.equal(row.tool, "add_to_cart");
      assert.equal(row.tier, "WRITE");
      assert.equal(row.outcome, "ok");
      assert.equal(row.customerUid, "ana@example.test");
      assert.equal(row.channel, "STOREFRONT");
      assert.ok(row.targetCode);
      assert.equal(JSON.parse(String(row.input)).code, "1981415");
    } finally {
      await app.close();
    }
  });

  it("never fails the turn when the audit can't be written", async () => {
    const { occAudit } = await import("../src/tools/audit.ts");
    const app = await startApp(
      occ,
      (_p, call) => (call === 0 ? { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] } : { text: "Added." }),
      {},
      0,
      [...catalogTools, ...cartTools],
      occAudit(client, "agent_service", "wrong-secret"),
    );
    try {
      const { events } = await chat(app.url, "add a BP-511A");
      assert.ok(events.some((e) => e.type === "cart_changed"));
      assert.equal(events.at(-1)?.type, "done");
    } finally {
      await app.close();
    }
  });
});

describe("model failure after a cart change", () => {
  it("says the cart changed instead of answering with a catalog search", async () => {
    const app = await startApp(
      occ,
      (_p, call) => (call === 0 ? { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] } : { throws: new Error("All credentials are cooling down") }),
      {},
      0,
      [...catalogTools, ...cartTools],
    );
    try {
      const { events } = await chat(app.url, "add a BP-511A and then compare cameras");
      assert.ok(events.some((e) => e.type === "cart_changed"));
      const notice = events.find((e) => e.type === "notice");
      assert.match(String(notice?.text), /stopped partway.*1 item/);
      assert.ok(!events.some((e) => e.type === "ui" && (e.block as { type: string }).type === "products"), "no catalog search");
      assert.equal(events.at(-1)?.type, "done");
    } finally {
      await app.close();
    }
  });
});
