import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { ProactiveEvents, payloadItem, str } from "../src/proactive/events.ts";
import { Inbox } from "../src/proactive/inbox.ts";
import { b2bCheckoutTools } from "../src/tools/b2b/checkout.ts";
import { b2cCustomerTools } from "../src/tools/b2c/customer.ts";
import { cartTools } from "../src/tools/cart.ts";
import { orderTools } from "../src/tools/orders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { startApp, testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

const AUTH = { user: "commerce", password: "hook-secret" };
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

async function app(extra: Parameters<typeof testConfig>[1] = {}) {
  return startApp(occ, () => ({ text: "ok" }), { webhookAuth: AUTH, ...extra }, 0, [...cartTools, ...orderTools, ...b2cCustomerTools, ...b2bCheckoutTools]);
}
const post = (base: string, kind: string, body: unknown, auth = basic(AUTH.user, AUTH.password)) =>
  fetch(`${base}/api/events/${kind}`, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify(body) });
const inboxOf = async (base: string, token: string) =>
  (await (await fetch(`${base}/api/inbox`, { headers: { authorization: `Bearer ${token}` } })).json()) as { messages: { id: string; kind: string; title: string; text: string; prompt: string; read: boolean }[]; unread: number };

describe("webhook payloads", () => {
  it("reads plain and OData-wrapped items and nested codes", () => {
    assert.deepEqual(payloadItem({ d: { code: "1" } }), { code: "1" });
    assert.deepEqual(payloadItem({ d: { results: [{ code: "2" }] } }), { code: "2" });
    assert.equal(str({ code: "APPROVED" }), "APPROVED");
    assert.equal(str({ uid: "ana@example.test" }), "ana@example.test");
    assert.equal(str("x"), "x");
    assert.equal(str({}), undefined);
  });
});

describe("events endpoint and inbox", () => {
  it("requires the shared webhook credential; is off without one", async () => {
    const a = await app();
    try {
      assert.equal((await post(a.url, "order", {}, "")).status, 401);
      assert.equal((await post(a.url, "order", {}, basic("commerce", "wrong"))).status, 401);
      assert.equal((await post(a.url, "order", { code: "1", status: "APPROVED", user: "x" })).status, 202);
    } finally {
      await a.close();
    }
    const off = await startApp(occ, () => ({ text: "ok" }));
    try {
      assert.equal((await post(off.url, "order", {})).status, 404);
    } finally {
      await off.close();
    }
  });

  it("tells the shopper about order status changes on this site, once each", async () => {
    const a = await app();
    try {
      const uid = SHOPPERS["shopper-a"]!;
      await post(a.url, "order", { d: { code: "00001234", status: { code: "PENDING_APPROVAL" }, user: { uid }, site: { uid: "electronics-spa" }, totalPrice: 6113.99 } });
      await post(a.url, "order", { code: "00001234", status: { code: "PENDING_APPROVAL" }, user: { uid }, site: { uid: "electronics-spa" } });
      await post(a.url, "order", { code: "00009999", status: "APPROVED", user: { uid }, site: { uid: "powertools-spa" } });
      await post(a.url, "order", { code: "00001234", status: "CREATED", user: { uid } });
      let box = await inboxOf(a.url, "shopper-a");
      assert.equal(box.messages.length, 1, "duplicate, other-site and uninteresting statuses are ignored");
      assert.equal(box.messages[0]!.title, "Order 00001234 is waiting for approval");
      assert.match(box.messages[0]!.text, /\(\$6,113\.99\) is over your approval limit/);
      assert.equal(box.messages[0]!.prompt, "What's the status of order 00001234?");
      assert.equal(box.unread, 1);

      await post(a.url, "order", { code: "00001234", status: { code: "REJECTED" }, user: { uid }, site: { uid: "electronics-spa" } });
      box = await inboxOf(a.url, "shopper-a");
      assert.deepEqual(box.messages.map((m) => m.title), ["Order 00001234 was rejected", "Order 00001234 is waiting for approval"], "newest first");
      assert.deepEqual((await inboxOf(a.url, "shopper-b")).messages, [], "only the user's own messages");
      assert.equal((await fetch(`${a.url}/api/inbox`)).status, 401);

      const read = await fetch(`${a.url}/api/inbox/read`, { method: "POST", headers: { authorization: "Bearer shopper-a", "content-type": "application/json" }, body: JSON.stringify({ ids: [box.messages[0]!.id] }) });
      assert.deepEqual(await read.json(), { marked: 1 });
      assert.equal((await inboxOf(a.url, "shopper-a")).unread, 1);
    } finally {
      await a.close();
    }
  });

  it("tells a shopper who set an alert through the assistant when the product is back, once", async () => {
    const a = await app();
    try {
      // The shopper asks the assistant for an alert (the watch hook records it for the inbox).
      const registry = new ToolRegistry(b2cCustomerTools);
      const watched: [string, boolean][] = [];
      const ctx: ToolContext = { occ: new OccClient(testConfig(occ)), req: { accessToken: "shopper-c" }, cart: {} as CartState, confirmations: new Map() as ConfirmationStore, onWatch: (c, on) => watched.push([c, on]) };
      await registry.execute({ id: "1", name: "watch_product", input: { productCode: "1981415" } }, ctx);
      assert.deepEqual(watched, [["1981415", true]], "watch_product reports the alert");

      // Through the app: the chat's watch hook is the inbox, so drive it via the events directly.
      const inbox = new Inbox();
      const events = new ProactiveEvents(testConfig(occ), new OccClient(testConfig(occ)), inbox);
      inbox.watch(SHOPPERS["shopper-c"]!, "1981415", true);
      assert.equal(await events.stock({ productCode: "1981415", available: 0, inStockStatus: { code: "notSpecified" } }), "not in stock");
      assert.equal(await events.stock({ productCode: "1981415", available: 12 }), "told 1 watcher(s)");
      const msgs = inbox.list(SHOPPERS["shopper-c"]!);
      assert.equal(msgs.length, 1);
      assert.match(msgs[0]!.title, /is back in stock$/);
      assert.match(msgs[0]!.prompt, /^Add the .* \(1981415\) to my cart\.$/);
      assert.equal(await events.stock({ productCode: "1981415", available: 20 }), "no watchers", "told once; the watch is done");
      inbox.watch("x@example.test", "nope", true);
      assert.equal(await events.stock({ productCode: "nope", available: 3 }), "product lookup failed: will retry", "kept: Commerce may still be starting");
      assert.ok(inbox.pendingStock.has("nope"));
    } finally {
      await a.close();
    }
  });

  it("keeps a back-in-stock event that arrives while Commerce is down, and tells the watcher on retry", async () => {
    const inbox = new Inbox();
    const uid = SHOPPERS["shopper-c"]!;
    inbox.watch(uid, "1981415", true);
    // An ImpEx import run with the storefront server stopped: the event arrives, OCC doesn't answer.
    const down = new ProactiveEvents(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" }), new OccClient(testConfig(occ, { occBaseUrl: "http://127.0.0.1:9/occ/v2" })), inbox);
    assert.equal(await down.stock({ productCode: "1981415", available: 25 }), "Commerce unreachable: will retry");
    assert.deepEqual([...inbox.pendingStock.keys()], ["1981415"]);
    assert.equal(inbox.list(uid).length, 0);
    assert.equal(await down.retryPendingStock(), 0, "still down: nothing told, still pending");
    assert.deepEqual([...inbox.pendingStock.keys()], ["1981415"]);

    const up = new ProactiveEvents(testConfig(occ), new OccClient(testConfig(occ)), inbox);
    assert.equal(await up.retryPendingStock(), 1);
    assert.equal(inbox.pendingStock.size, 0);
    assert.match(inbox.list(uid)[0]!.title, /is back in stock$/);
    assert.equal(await up.retryPendingStock(), 0, "nothing left to retry");
  });

  it("gives up on a back-in-stock event after a day of failed lookups", async () => {
    let now = Date.parse("2026-12-01T10:00:00Z");
    const inbox = new Inbox(undefined, () => now);
    inbox.watch(SHOPPERS["shopper-c"]!, "gone", true);
    const events = new ProactiveEvents(testConfig(occ), new OccClient(testConfig(occ)), inbox, () => now);
    assert.equal(await events.stock({ productCode: "gone", available: 2 }), "product lookup failed: will retry");
    now += 25 * 3_600_000;
    assert.equal(await events.retryPendingStock(), 0);
    assert.equal(inbox.pendingStock.size, 0, "dropped after a day");
  });

  it("reminds about carts left untouched with items, once per cart version", () => {
    let now = Date.parse("2026-12-01T10:00:00Z");
    const inbox = new Inbox(undefined, () => now);
    const events = new ProactiveEvents(testConfig(occ), new OccClient(testConfig(occ)), inbox, () => now);
    const uid = SHOPPERS["shopper-d"]!;
    assert.match(events.cart({ code: "c1", user: { uid: "anonymous" }, totalUnitCount: 2 }), /ignored/);
    assert.match(events.cart({ code: "c1", user: { uid }, site: { uid: "electronics-spa" }, totalUnitCount: 2, modifiedtime: "2026-12-01T10:00:00Z" }), /tracked \(2 units\)/);
    const day = 24 * 3_600_000;
    now += day - 1000;
    assert.equal(events.sweepIdleCarts(day), 0, "not idle yet");
    now += 2000;
    assert.equal(events.sweepIdleCarts(day), 1);
    assert.equal(events.sweepIdleCarts(day), 0, "reminded once");
    assert.match(inbox.list(uid)[0]!.text, /Your cart still has 2 items.*coupons/);
    events.cart({ code: "c1", user: { uid }, totalUnitCount: 3, modifiedtime: new Date(now).toISOString() });
    now += day + 1000;
    assert.equal(events.sweepIdleCarts(day), 1, "a changed cart that goes idle again is reminded again");
    events.cart({ code: "c2", user: { uid }, totalUnitCount: 1, modifiedtime: new Date(now).toISOString() });
    events.order({ code: "o1", status: "APPROVED", user: { uid } });
    now += day + 1000;
    assert.equal(events.sweepIdleCarts(day), 0, "an order clears the user's carts");
    assert.match(events.cart({ code: "c4", user: { uid }, totalPrice: 39.99, modifiedtime: new Date(now).toISOString() }), /tracked \(has items\)/, "the Commerce event has totalPrice, not a count");
    now += day + 1000;
    assert.equal(events.sweepIdleCarts(day), 1);
    assert.match(inbox.list(uid)[0]!.text, /^Your cart still has items\./);
    assert.match(events.cart({ code: "c5", user: { uid }, totalPrice: 0 }), /tracked \(0 units\)/, "an empty cart isn't reminded");
    events.cart({ code: "c3", user: { uid }, totalUnitCount: 1, saveTime: "2026-12-01T10:00:00Z" });
    assert.equal(inbox.carts.has("c3"), false, "saved carts aren't idle");
  });

  it("shows an approver the orders waiting for them when they open the assistant (B2B)", async () => {
    const b2b = await startApp(occ, () => ({ text: "ok" }), { webhookAuth: AUTH, siteChannel: "b2b" }, 0, [...cartTools, ...orderTools, ...b2bCheckoutTools]);
    try {
      // The limited buyer places an order over their limit (mock: it goes to approval when read).
      const registry = new ToolRegistry([...cartTools, ...orderTools, ...b2bCheckoutTools]);
      const ctx: ToolContext = { occ: new OccClient(testConfig(occ, { siteChannel: "b2b" })), req: { accessToken: "buyer-limit" }, cart: {}, confirmations: new Map(), siteChannel: "b2b", customerUid: SHOPPERS["buyer-limit"], limits: { maxQtyPerLine: 1000, maxCartValue: 250000 } };
      await registry.execute({ id: "1", name: "add_to_cart", input: { code: "1981415", quantity: 2 } }, ctx);
      await registry.execute({ id: "2", name: "set_checkout_details", input: { purchaseOrderNumber: "PO-INBOX" } }, ctx);
      const proposal = await registry.execute({ id: "3", name: "place_order", input: {} }, ctx);
      const card = proposal.output?.ui;
      assert.ok(card?.type === "confirm");
      const done = await registry.confirm(card.id, "confirm", ctx);
      assert.ok(done.status === "done");
      const order = (done.output.forModel as { order: string }).order;

      const box = await inboxOf(b2b.url, "approver-a");
      const msg = box.messages.find((m) => m.kind === "approval_needed");
      assert.ok(msg, "the approver sees it");
      assert.equal(msg.title, `Order ${order} needs your approval`);
      assert.match(msg.text, /Buyer Limit placed order .* \(PO PO-INBOX\)\. It waits for your decision\./);
      assert.equal((await inboxOf(b2b.url, "approver-a")).messages.filter((m) => m.kind === "approval_needed").length, 1, "once per approval");
      assert.deepEqual((await inboxOf(b2b.url, "buyer-a")).messages, [], "buyers who aren't approvers get nothing from this");

      // Once decided (here, approved through the approval flow), the message is settled on the next refresh.
      const approver: ToolContext = { ...ctx, req: { accessToken: "approver-a" }, customerUid: SHOPPERS["approver-a"], confirmations: new Map() };
      const { approvalTools } = await import("../src/tools/b2b/approvals.ts");
      const areg = new ToolRegistry(approvalTools);
      const decide = await areg.execute({ id: "4", name: "decide_approval", input: { code: `A${order}`, decision: "APPROVE" } }, approver);
      assert.ok(decide.output?.ui?.type === "confirm");
      assert.equal((await areg.confirm(decide.output.ui.id, "confirm", approver)).status, "done");
      const settled = (await inboxOf(b2b.url, "approver-a")).messages.find((m) => m.title === `Order ${order} needs your approval`);
      assert.equal(settled?.read, true, "decided approvals no longer show as unread");
    } finally {
      await b2b.close();
    }
  });
});
