import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { cartTools } from "../src/tools/cart.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { b2cCheckoutTools } from "../src/tools/b2c/checkout.ts";
import { orderTools } from "../src/tools/orders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { lastToolResults } from "./fake-anthropic.ts";
import { startApp, testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, type MockOcc } from "./mock-occ.ts";

const checkoutTools = [...orderTools, ...b2cCheckoutTools];

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
});
after(() => occ.close());

function harness(token?: string) {
  const audit: AuditEntry[] = [];
  const registry = new ToolRegistry([...cartTools, ...checkoutTools], (e) => audit.push(e));
  const cart: CartState = {};
  const confirmations: ConfirmationStore = new Map();
  const ctx: ToolContext = {
    occ: client,
    req: token ? { accessToken: token } : {},
    cart,
    sessionId: "s-checkout",
    ...(token ? { customerUid: SHOPPERS[token] } : {}),
    confirmations,
    limits: { maxQtyPerLine: 20, maxCartValue: 5000 },
  };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
  return { call, registry, ctx, cart, confirmations, audit };
}

const orderPosts = () => occ.requests.filter((u) => u.pathname.endsWith("/users/current/orders") && u.searchParams.has("cartId")).length;

async function readyToPlace(token: string) {
  const h = harness(token);
  await h.call("add_to_cart", { code: "1981415" });
  const set = await h.call("set_checkout_details", {});
  assert.equal(set.error, false, set.forModel);
  const proposal = await h.call("place_order", {});
  assert.equal(proposal.error, false, proposal.forModel);
  const card = proposal.exec.output?.ui;
  assert.equal(card?.type, "confirm");
  return { ...h, proposal, id: card?.type === "confirm" ? card.id : "" };
}

describe("checkout tools and the confirmation gate", () => {
  it("sets saved address, cheapest delivery and saved card; refuses without them", async () => {
    const h = harness("shopper-c");
    await h.call("add_to_cart", { code: "1981415" });
    const set = await h.call("set_checkout_details", {});
    assert.equal(set.forModel.deliverTo, "1 Test Street, New York, New York, 10001");
    assert.match(set.forModel.delivery, /Standard Delivery .* \$11\.99/);
    assert.equal(set.forModel.payWith, "Visa ending 1111, expires 12/2030");
    assert.ok(set.exec.output?.prices.includes(11.99));

    const premium = await h.call("set_checkout_details", { deliveryModeId: "premium-gross" });
    assert.match(premium.forModel.delivery, /Premium/);
    const bad = await h.call("set_checkout_details", { deliveryModeId: "drone" });
    assert.equal(bad.error, true, "an unknown id is never swapped for another");

    const none = harness("shopper-f");
    await none.call("add_to_cart", { code: "1981415" });
    const refused = await none.call("set_checkout_details", {});
    assert.equal(refused.error, true);
    assert.match(refused.forModel, /no saved delivery address.*storefront checkout/);

    const guest = harness();
    await guest.call("add_to_cart", { code: "1981415" });
    assert.match((await guest.call("place_order", {})).forModel, /signed in/);
  });

  it("place_order only proposes: shows the card, places nothing", async () => {
    const before = orderPosts();
    const { proposal, confirmations, id, audit } = await readyToPlace("shopper-a");
    assert.equal(proposal.forModel.awaiting_confirmation, true);
    assert.match(proposal.forModel.note, /Nothing has happened yet/);
    const card = proposal.exec.output?.ui;
    assert.ok(card?.type === "confirm");
    assert.deepEqual(card.details.map((d) => d.label), ["Deliver to", "Delivery", "Pay with"]);
    assert.equal(card.totals.at(-1)?.value, "$51.98"); // $39.99 + $11.99 delivery
    assert.equal(card.confirmLabel, "Place order · $51.98");
    assert.equal(orderPosts(), before);
    assert.equal(confirmations.get(id)?.state, "pending");
    assert.equal(audit.filter((a) => a.tier === "commit").length, 0, "proposals aren't commits");
  });

  it("places the order once on confirm; a repeated confirm returns the same order", async () => {
    const before = orderPosts();
    const { registry, ctx, id, audit, cart } = await readyToPlace("shopper-b");
    const first = await registry.confirm(id, "confirm", ctx);
    assert.equal(first.status, "done");
    assert.ok(first.status === "done" && !first.repeated);
    const order = first.status === "done" ? (first.output.forModel as { order: string; total: string }) : undefined;
    assert.match(order!.order, /^\d+$/);
    assert.equal(order!.total, "$51.98");
    assert.equal(first.status === "done" && first.output.cartChanged?.totalUnits, 0);
    assert.equal(cart.ref, undefined, "the cart became the order");

    const again = await registry.confirm(id, "confirm", ctx);
    assert.ok(again.status === "done" && again.repeated);
    assert.equal(orderPosts() - before, 1, "one order");

    const row = audit.find((a) => a.tier === "commit")!;
    assert.equal(row.tool, "place_order");
    assert.equal(row.confirmedByUser, true);
    assert.equal(row.idempotencyKey, id);
    assert.equal(row.outcome, "ok");
    assert.equal(row.customerUid, "ben@example.test");

    const list = await harness("shopper-b").call("list_orders", {});
    assert.equal(list.forModel.orders[0].code, order!.order);
    const detail = await harness("shopper-b").call("get_order", { code: order!.order });
    assert.equal(detail.forModel.total, "$51.98");
    assert.equal(detail.forModel.paidWith, "Visa ending 1111, expires 12/2030");
    assert.equal((await harness("shopper-a").call("get_order", { code: order!.order })).error, true, "not another shopper's order");
  });

  it("refuses when the cart changed after the card was shown", async () => {
    const before = orderPosts();
    const { registry, ctx, id, call, confirmations } = await readyToPlace("shopper-d");
    await call("add_to_cart", { code: "1981415" });
    const r = await registry.confirm(id, "confirm", ctx);
    assert.equal(r.status, "refused");
    assert.match(r.status === "refused" ? r.reason : "", /Something changed/);
    assert.equal(confirmations.get(id)?.state, "stale");
    assert.equal(orderPosts(), before);
    assert.equal((await registry.confirm(id, "confirm", ctx)).status, "refused", "a stale card stays unusable");
  });

  it("cancel, expiry, another shopper and a newer card all leave nothing ordered", async () => {
    const before = orderPosts();
    const a = await readyToPlace("shopper-e");
    assert.equal((await a.registry.confirm(a.id, "cancel", a.ctx)).status, "cancelled");
    assert.equal((await a.registry.confirm(a.id, "confirm", a.ctx)).status, "cancelled");

    const b = await a.call("place_order", {});
    const id2 = b.exec.output?.ui?.type === "confirm" ? b.exec.output.ui.id : "";
    a.confirmations.get(id2)!.expiresAt = Date.now() - 1;
    assert.match(JSON.stringify(await a.registry.confirm(id2, "confirm", a.ctx)), /expired/);

    const c = await a.call("place_order", {});
    const id3 = c.exec.output?.ui?.type === "confirm" ? c.exec.output.ui.id : "";
    const other = { ...a.ctx, customerUid: "someone-else@example.test" };
    assert.match(JSON.stringify(await a.registry.confirm(id3, "confirm", other)), /different account/);

    const d = await a.call("place_order", {});
    const id4 = d.exec.output?.ui?.type === "confirm" ? d.exec.output.ui.id : "";
    assert.notEqual(id4, id3);
    assert.equal(a.confirmations.get(id3)?.state, "stale", "a newer card replaces the unanswered one");
    assert.equal((await a.registry.confirm("00000000-0000-4000-8000-000000000000", "confirm", a.ctx)).status, "refused");
    assert.equal(orderPosts(), before);
  });
});

describe("checkout over /api/chat and /api/confirm", () => {
  it("shows the card in the chat, places the order on confirm, and tells the model next turn", async () => {
    const app = await startApp(
      occ,
      (params, call) => {
        if (call === 0) return { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] };
        if (call === 1) return { tools: [{ name: "set_checkout_details", input: {} }] };
        if (call === 2) return { tools: [{ name: "place_order", input: {} }] };
        if (call === 3) return { text: `Please review the card and press Confirm. ${lastToolResults(params).length}` };
        return { text: "Thanks!" };
      },
      {},
      0,
      [...catalogTools, ...cartTools, ...checkoutTools],
    );
    const sse = async (path: string, body: unknown, token?: string) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${app.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await res.text();
      return {
        status: res.status,
        events: text.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown }),
        text,
      };
    };
    try {
      const before = orderPosts();
      const turn = await sse("/api/chat", { message: "buy a BP-511A and check out" }, "shopper-g");
      const sessionId = turn.events.find((e) => e.type === "session")!.sessionId as string;
      const card = turn.events.find((e) => e.type === "ui" && (e.block as { type: string }).type === "confirm")!.block as { id: string };
      assert.ok(card.id);
      assert.equal(orderPosts(), before, "no order from the chat turn");

      assert.equal((await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" })).status, 403, "must be signed in");
      assert.equal((await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" }, "shopper-b")).status, 403, "another account");

      const done = await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" }, "shopper-g");
      assert.equal(done.status, 200);
      const order = done.events.find((e) => e.type === "ui")!.block as { type: string; code: string };
      assert.equal(order.type, "order");
      assert.ok(done.events.some((e) => e.type === "cart_changed" && e.totalUnits === 0));
      const text = done.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      assert.equal(text, `Done: order ${order.code} is placed, total $51.98. You'll find it under My Account > Order History.`);
      assert.equal(orderPosts() - before, 1);

      const repeat = await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" }, "shopper-g");
      assert.match(repeat.text, /already done/);
      assert.equal(orderPosts() - before, 1);

      await sse("/api/chat", { sessionId, message: "thanks" }, "shopper-g");
      const last = app.fake.calls.at(-1)!;
      const userText = JSON.stringify(last.messages.at(-1));
      assert.match(userText, new RegExp(`Since your last reply: The shopper pressed Confirm on the card and order ${order.code} was placed`));
    } finally {
      await app.close();
    }
  });

  it("points to the card when the model fails after showing it", async () => {
    const app = await startApp(
      occ,
      (_p, call) => {
        if (call === 0) return { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] };
        if (call === 1) return { tools: [{ name: "set_checkout_details", input: {} }] };
        if (call === 2) return { tools: [{ name: "place_order", input: {} }] };
        return { throws: new Error("All credentials are cooling down") };
      },
      {},
      0,
      [...catalogTools, ...cartTools, ...checkoutTools],
    );
    try {
      const res = await fetch(`${app.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer shopper-c" },
        body: JSON.stringify({ message: "check out" }),
      });
      const events = (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
      assert.ok(events.some((e) => e.type === "ui" && e.block.type === "confirm"));
      const notices = events.filter((e) => e.type === "notice").map((e) => e.text);
      assert.equal(notices.length, 1);
      assert.match(notices[0], /Nothing has been done yet. Review the confirmation card/);
    } finally {
      await app.close();
    }
  });
});
