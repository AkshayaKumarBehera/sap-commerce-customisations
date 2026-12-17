import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { cartTools } from "../src/tools/cart.ts";
import { careTools } from "../src/tools/care.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { b2cCheckoutTools } from "../src/tools/b2c/checkout.ts";
import { orderTools } from "../src/tools/orders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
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
  const registry = new ToolRegistry([...cartTools, ...checkoutTools, ...careTools], (e) => audit.push(e));
  const cart: CartState = {};
  const confirmations: ConfirmationStore = new Map();
  const ctx: ToolContext = {
    occ: client,
    req: token ? { accessToken: token } : {},
    cart,
    sessionId: "s-care",
    ...(token ? { customerUid: SHOPPERS[token] } : {}),
    confirmations,
    limits: { maxQtyPerLine: 20, maxCartValue: 5000 },
  };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
  const cardId = (r: Awaited<ReturnType<typeof call>>) => (r.exec.output?.ui?.type === "confirm" ? r.exec.output.ui.id : "");
  return { call, cardId, registry, ctx, confirmations, audit };
}

/** Places a real (mock) order of two BP-511A batteries for the shopper and returns its code. */
async function placeOrder(token: string): Promise<string> {
  const h = harness(token);
  await h.call("add_to_cart", { code: "1981415", quantity: 2 });
  await h.call("set_checkout_details", {});
  const proposal = await h.call("place_order", {});
  const done = await h.registry.confirm(h.cardId(proposal), "confirm", h.ctx);
  assert.equal(done.status, "done");
  return (done.status === "done" ? (done.output.forModel as { order: string }) : { order: "" }).order;
}

const posts = (suffix: string) => occ.requests.filter((u) => u.pathname.endsWith(suffix)).length;

describe("order cancellation", () => {
  it("only proposes; cancels once on confirm, with the tool's own receipt", async () => {
    const code = await placeOrder("shopper-a");
    const h = harness("shopper-a");
    const before = posts("/cancellation");
    const proposal = await h.call("cancel_order", { orderCode: code });
    assert.equal(proposal.forModel.awaiting_confirmation, true);
    const card = proposal.exec.output?.ui;
    assert.ok(card?.type === "confirm");
    assert.equal(card.title, `Cancel order ${code}?`);
    assert.deepEqual(card.lines.map((l) => [l.quantity, l.total]), [[2, "$79.98"]]);
    assert.equal(card.confirmLabel, "Cancel order");
    assert.equal(posts("/cancellation"), before, "nothing cancelled by the proposal");

    const done = await h.registry.confirm(card.id, "confirm", h.ctx);
    assert.ok(done.status === "done");
    assert.equal(done.output.receipt?.text, `Done: order ${code} is cancelled. You'll see it under My Account > Order History.`);
    assert.ok((await h.registry.confirm(card.id, "confirm", h.ctx)).status === "done");
    assert.equal(posts("/cancellation") - before, 1, "one cancellation");
    const row = h.audit.find((a) => a.tier === "commit")!;
    assert.deepEqual([row.tool, row.cartId, row.confirmedByUser, row.idempotencyKey], ["cancel_order", code, true, card.id]);

    const again = await h.call("cancel_order", { orderCode: code });
    assert.equal(again.error, true);
    assert.match(again.forModel, /can't be cancelled any more/);
  });

  it("partial cancel never widens the request; Cancel on the card keeps the order", async () => {
    const code = await placeOrder("shopper-b");
    const h = harness("shopper-b");
    assert.match((await h.call("cancel_order", { orderCode: code, items: [{ productCode: "1981415", quantity: 3 }] })).forModel, /Only 2 of/);
    assert.match((await h.call("cancel_order", { orderCode: code, items: [{ productCode: "nope" }] })).forModel, /has no line nope/);
    const one = await h.call("cancel_order", { orderCode: code, items: [{ productCode: "1981415", quantity: 1 }] });
    const card = one.exec.output?.ui;
    assert.ok(card?.type === "confirm");
    assert.match(card.title, /Cancel these items/);
    const kept = await h.registry.confirm(card.id, "cancel", h.ctx);
    assert.deepEqual(kept, { status: "cancelled", text: `Kept. Order ${code} is unchanged.`, note: `The shopper pressed Cancel on the cancellation card for order ${code}; the order is unchanged.` });
  });

  it("refuses a stale card when the order shipped in the meantime", async () => {
    const code = await placeOrder("shopper-c");
    const h = harness("shopper-c");
    const before = posts("/cancellation");
    const card = h.cardId(await h.call("cancel_order", { orderCode: code }));
    occ.ship(code);
    const r = await h.registry.confirm(card, "confirm", h.ctx);
    assert.equal(r.status, "refused");
    assert.match(r.status === "refused" ? r.reason : "", /Something changed/);
    assert.equal(posts("/cancellation"), before);
    assert.match((await h.call("cancel_order", { orderCode: code })).forModel, /can be returned instead \(create_return\)/);
  });
});

describe("returns", () => {
  it("refuses an unshipped order and points to cancelling instead", async () => {
    const code = await placeOrder("shopper-d");
    const r = await harness("shopper-d").call("create_return", { orderCode: code });
    assert.equal(r.error, true);
    assert.match(r.forModel, /can't be returned yet.*cancel_order/);
  });

  it("proposes, then creates one return on confirm; list_returns shows it", async () => {
    const code = await placeOrder("shopper-e");
    occ.ship(code);
    const h = harness("shopper-e");
    const before = posts("/orderReturns");
    const proposal = await h.call("create_return", { orderCode: code, items: [{ productCode: "1981415", quantity: 1 }] });
    const card = proposal.exec.output?.ui;
    assert.ok(card?.type === "confirm");
    assert.equal(card.title, `Return items from order ${code}?`);
    assert.deepEqual(card.lines.map((l) => [l.quantity, l.total]), [[1, "$39.99"]]);
    assert.match(card.notice ?? "", /store works out the refund/);
    assert.equal(posts("/orderReturns"), before, "nothing returned by the proposal");

    const done = await h.registry.confirm(card.id, "confirm", h.ctx);
    assert.ok(done.status === "done");
    const rma = (done.output.forModel as { rma: string }).rma;
    assert.equal(done.output.receipt?.text, `Done: return ${rma} is requested for order ${code} (refund $39.99). You'll find it under My Account > Returns.`);
    assert.equal(done.output.ui?.type, "returns");
    assert.match((await h.registry.confirm(card.id, "confirm", h.ctx) as { output: { receipt: { repeatText: string } } }).output.receipt.repeatText, /already done/);
    assert.equal(posts("/orderReturns") - before, 1, "one return request");

    const list = await h.call("list_returns", {});
    assert.equal(list.forModel.returns[0].rma, rma);
    assert.equal(list.forModel.returns[0].refundTotal, "$39.99");

    // One unit is left to return; asking for both is refused.
    assert.match((await h.call("create_return", { orderCode: code, items: [{ productCode: "1981415", quantity: 2 }] })).forModel, /Only 1 of/);
    assert.equal((await harness("shopper-a").call("create_return", { orderCode: code })).error, true, "not another shopper's order");
  });

  it("guests are asked to sign in", async () => {
    for (const tool of ["list_returns", "create_return", "cancel_order", "list_tickets", "create_ticket"]) {
      const r = await harness().call(tool, { orderCode: "00000001", subject: "Help me", message: "Where is my parcel?" });
      assert.match(r.forModel, /signed in/, tool);
    }
  });
});

describe("support tickets", () => {
  it("opens a ticket linked to the shopper's order, lists, reads and replies", async () => {
    const code = await placeOrder("shopper-g");
    const h = harness("shopper-g");
    const created = await h.call("create_ticket", { subject: "Battery arrived damaged", message: "One of the two batteries has a cracked case.", category: "PROBLEM", orderCode: code });
    assert.equal(created.error, false, created.forModel);
    assert.equal(created.forModel.created, true);
    assert.equal(created.forModel.order, code);
    const id = created.forModel.id as string;
    const block = created.exec.output?.ui;
    assert.ok(block?.type === "ticket");
    assert.equal(block.messages[0]?.text, "One of the two batteries has a cracked case.");
    assert.equal(h.audit.find((a) => a.tool === "create_ticket")?.tier, "write");

    assert.match((await h.call("create_ticket", { subject: "Help", message: "About this order", orderCode: "99999999" })).forModel, /isn't one of the shopper's orders/);

    const list = await h.call("list_tickets", {});
    assert.equal(list.forModel.tickets[0].id, id);
    assert.equal(list.forModel.tickets[0].status, "Open");

    await h.call("reply_to_ticket", { id, message: "Photo attached in my email." });
    const read = await h.call("get_ticket", { id });
    assert.deepEqual(read.forModel.messages_untrusted.map((m: { text: string }) => m.text), ["One of the two batteries has a cracked case.", "Photo attached in my email."]);
    assert.equal((await harness("shopper-a").call("get_ticket", { id })).error, true, "not another shopper's ticket");
  });
});

describe("parcel tracking", () => {
  it("says a shipment hasn't shipped, then quotes the carrier's tracking once it has", async () => {
    const code = await placeOrder("shopper-b");
    const h = harness("shopper-b");
    const before = await h.call("track_order", { orderCode: code });
    assert.equal(before.error, false, before.forModel);
    assert.equal(before.forModel.shipments[0].tracking, "Not shipped yet, so there's no tracking.");
    occ.ship(code);
    const after = await h.call("track_order", { orderCode: code });
    const s0 = after.forModel.shipments[0];
    assert.deepEqual([s0.status, s0.carrier, s0.trackingNumber, s0.expectedArrival], ["Shipped", "Mock Carrier", `TRK${code}`, "2026-12-03"]);
    assert.equal(s0.latestEvents.at(-1).detail, "Arrived at sorting centre");
    assert.equal((await harness("shopper-a").call("track_order", { orderCode: code })).error, true, "not another shopper's order");
  });
});

describe("hand-off to customer service", () => {
  it("opens a ticket carrying the summary and the chat so far", async () => {
    const app = await startApp(
      occ,
      (_p, call) => {
        if (call === 0) return { text: "We have several tripods; the Flexi-Tripod is popular." };
        if (call === 1) return { tools: [{ name: "handoff_to_human", input: { summary: "Wants to discuss a bulk order of tripods for a school." } }] };
        return { text: "Done, I've passed this to customer service." };
      },
      {},
      0,
      [...catalogTools, ...cartTools, ...checkoutTools, ...careTools],
    );
    const sse = async (body: unknown) => {
      const res = await fetch(`${app.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer shopper-d" }, body: JSON.stringify(body) });
      return (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown });
    };
    try {
      const first = await sse({ message: "Do you have tripods?" });
      const sessionId = first.find((e) => e.type === "session")!.sessionId as string;
      const second = await sse({ sessionId, message: "I'd like to talk to a person about a bulk order." });
      const block = second.find((e) => e.type === "ui")!.block as { type: string; id: string; title: string };
      assert.equal(block.type, "ticket");
      assert.match(block.title, /Passed to customer service/);
      const ticket = await harness("shopper-d").call("get_ticket", { id: block.id });
      assert.match(ticket.forModel.subject, /^Chat hand-off: Wants to discuss a bulk order/);
      const text = ticket.forModel.messages_untrusted[0].text as string;
      assert.match(text, /Shopper: Do you have tripods\?\nAssistant: We have several tripods; the Flexi-Tripod is popular\.\nShopper: I'd like to talk to a person about a bulk order\./);
      assert.equal(ticket.forModel.status, "Open");
    } finally {
      await app.close();
    }
  });

  it("keeps the newest lines when the chat is long", async () => {
    const { transcriptText } = await import("../src/tools/care.ts");
    const lines = Array.from({ length: 50 }, (_, i) => ({ from: (i % 2 ? "assistant" : "shopper") as "shopper" | "assistant", text: `message ${i} ${"x".repeat(80)}` }));
    const out = transcriptText(lines, 500);
    assert.ok(out.length <= 560);
    assert.match(out, /^\(earlier messages left out\)/);
    assert.match(out, /message 49/);
  });
});

describe("care over /api/confirm", () => {
  it("replies with the cancellation receipt and tells the model next turn", async () => {
    const code = await placeOrder("shopper-a");
    const app = await startApp(
      occ,
      (_p, call) => (call === 0 ? { tools: [{ name: "cancel_order", input: { orderCode: code } }] } : { text: "Review the card and press Confirm." }),
      {},
      0,
      [...catalogTools, ...cartTools, ...checkoutTools, ...careTools],
    );
    const sse = async (path: string, body: unknown) => {
      const res = await fetch(`${app.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer shopper-a" }, body: JSON.stringify(body) });
      return (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown });
    };
    try {
      const turn = await sse("/api/chat", { message: `cancel order ${code}` });
      const sessionId = turn.find((e) => e.type === "session")!.sessionId as string;
      const card = turn.find((e) => e.type === "ui")!.block as { id: string; type: string };
      assert.equal(card.type, "confirm");
      const done = await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" });
      assert.ok(done.some((e) => e.type === "tool" && e.name === "commit:cancel_order" && e.status === "done"));
      assert.match(done.filter((e) => e.type === "text").map((e) => e.delta).join(""), new RegExp(`^Done: order ${code} is cancelled`));
      await sse("/api/chat", { sessionId, message: "thanks" });
      assert.match(JSON.stringify(app.fake.calls.at(-1)!.messages.at(-1)), new RegExp(`Since your last reply: The shopper pressed Confirm and order ${code} is cancelled`));
    } finally {
      await app.close();
    }
  });
});
