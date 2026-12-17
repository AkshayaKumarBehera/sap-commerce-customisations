import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { b2bCheckoutTools } from "../src/tools/b2b/checkout.ts";
import { cartTools } from "../src/tools/cart.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { createTools } from "../src/tools/index.ts";
import { orderTools } from "../src/tools/orders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { startApp, testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ, { siteChannel: "b2b" }));
});
after(() => occ.close());

const B2B_TOOLS = [...cartTools, ...orderTools, ...b2bCheckoutTools];

function harness(token?: string) {
  const audit: AuditEntry[] = [];
  const registry = new ToolRegistry(B2B_TOOLS, (e) => audit.push(e));
  const cart: CartState = {};
  const confirmations: ConfirmationStore = new Map();
  const ctx: ToolContext = {
    occ: client,
    req: token ? { accessToken: token } : {},
    cart,
    sessionId: "s-b2b",
    siteChannel: "b2b",
    ...(token ? { customerUid: SHOPPERS[token] } : {}),
    confirmations,
    limits: { maxQtyPerLine: 20, maxCartValue: 5000 },
  };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
  const cardOf = (r: Awaited<ReturnType<typeof call>>) => {
    const ui = r.exec.output?.ui;
    assert.ok(ui?.type === "confirm", "expected a confirmation card");
    return ui;
  };
  return { call, cardOf, registry, ctx, cart, audit };
}

const placements = () => occ.requests.filter((u) => u.pathname.endsWith("/orgUsers/current/orders")).length;

describe("B2B checkout on account", () => {
  it("lists cost centres with budget limits and unit addresses", async () => {
    const { call } = harness("buyer-a");
    const r = await call("list_cost_centers", {});
    assert.deepEqual(r.forModel.costCenters[0], {
      id: "Rustic_Retail",
      name: "Retail",
      unit: "Rustic Retail",
      budgets: [{ name: "Monthly 2.5K USD", limit: "$2500.00", until: "2034-07-12" }],
      deliveryAddresses: [{ id: "unit-addr-1", address: "3000 Lombard Street, San Francisco, 94123" }],
    });
    assert.ok(r.exec.output?.prices.includes(2500), "budget limits count as known amounts");
    assert.match((await harness().call("list_cost_centers", {})).forModel, /signed in/);
  });

  it("sets account payment, cost centre, PO, unit address and delivery; proposes; places once on Confirm", async () => {
    const { call, cardOf, registry, ctx, audit } = harness("buyer-a");
    await call("add_to_cart", { code: "1981415" });
    assert.match((await call("place_order", {})).forModel, /no account payment, cost centre, delivery address, delivery mode/);

    const set = await call("set_checkout_details", { purchaseOrderNumber: "PO-4711" });
    assert.equal(set.error, false, set.forModel);
    assert.deepEqual(
      [set.forModel.payWith, set.forModel.costCenter, set.forModel.purchaseOrderNumber, set.forModel.deliverTo],
      ["Company account", "Retail", "PO-4711", "3000 Lombard Street, San Francisco, 94123"],
    );
    assert.match(set.forModel.delivery, /Standard Delivery/);
    assert.equal(set.forModel.budgets[0].limit, "$2500.00");

    const before = placements();
    const proposal = await call("place_order", {});
    const card = cardOf(proposal);
    assert.deepEqual(card.details.map((d) => [d.label, d.value]).slice(0, 3), [["Pay with", "Company account"], ["Cost centre", "Retail"], ["PO number", "PO-4711"]]);
    assert.match(card.notice ?? "", /company account.*approver/);
    assert.equal(placements(), before, "nothing ordered by the proposal");

    const done = await registry.confirm(card.id, "confirm", ctx);
    assert.ok(done.status === "done");
    const r = done.output.forModel as { order: string; awaitingApproval: boolean };
    assert.equal(r.awaitingApproval, false);
    assert.match(done.output.receipt!.text, new RegExp(`^Done: order ${r.order} is placed, total \\$51\\.98 on your company account\\.`));
    assert.match(done.output.receipt!.text, /If it's over your approval limit, it goes to your approver/, "status not classified yet: hedged, not 'no approval needed'");
    assert.ok((await registry.confirm(card.id, "confirm", ctx)).status === "done");
    assert.equal(placements() - before, 1, "one order");
    assert.equal(audit.find((a) => a.tier === "commit")?.confirmedByUser, true);

    const detail = await call("get_order", { code: r.order });
    assert.deepEqual([detail.forModel.costCenter, detail.forModel.purchaseOrderNumber], ["Retail", "PO-4711"]);
  });

  it("says when an order waits for the approver", async () => {
    const { call, cardOf, registry, ctx } = harness("buyer-limit");
    await call("add_to_cart", { code: "1981415", quantity: 2 });
    await call("set_checkout_details", {});
    const done = await registry.confirm(cardOf(await call("place_order", {})).id, "confirm", ctx);
    assert.ok(done.status === "done");
    assert.equal((done.output.forModel as { awaitingApproval: boolean }).awaitingApproval, true);
    assert.match(done.output.receipt!.text, /over your approval limit, so it waits for your approver/);
    assert.match(done.output.receipt!.note, /waiting for their approver/);
    assert.equal(done.output.ui?.type === "order" && done.output.ui.title, `Order ${(done.output.forModel as { order: string }).order} waiting for approval`);
  });

  it("refuses an unknown cost centre and a stale card", async () => {
    const { call, cardOf, registry, ctx } = harness("buyer-b");
    await call("add_to_cart", { code: "1981415" });
    assert.match((await call("set_checkout_details", { costCenterId: "Nope" })).forModel, /isn't one the buyer can charge/);
    await call("set_checkout_details", { purchaseOrderNumber: "PO-1" });
    const card = cardOf(await call("place_order", {}));
    await call("set_checkout_details", { purchaseOrderNumber: "PO-2" });
    const r = await registry.confirm(card.id, "confirm", ctx);
    assert.equal(r.status, "refused", "a changed PO number makes the card stale");
  });

  it("reorders a past order into a new cart", async () => {
    const { call, cardOf, registry, ctx } = harness("buyer-b");
    await call("set_checkout_details", {});
    const done = await registry.confirm(cardOf(await call("place_order", {})).id, "confirm", ctx);
    assert.ok(done.status === "done");
    const code = (done.output.forModel as { order: string }).order;

    const again = harness("buyer-b");
    const r = await again.call("reorder", { orderCode: code });
    assert.equal(r.error, false, r.forModel);
    assert.equal(r.forModel.reorderedFrom, code);
    assert.deepEqual(r.forModel.entries.map((l: { code: string; quantity: number }) => [l.code, l.quantity]), [["1981415", 1]]);
    assert.equal(r.exec.output?.ui?.type, "cart");
    assert.equal(r.exec.output?.cartChanged?.totalUnits, 1);
    assert.equal((await again.call("view_cart", {})).forModel.entries[0].code, "1981415", "later cart tools use the reordered cart");
    assert.equal((await harness("buyer-a").call("reorder", { orderCode: code })).error, true, "not another buyer's order");
  });
});

describe("channel wiring", () => {
  it("B2B sites get account checkout and reorder, not card checkout or B2C extras", () => {
    const tools = createTools(testConfig(occ, { siteChannel: "b2b" }));
    const names = tools.map((t) => t.name);
    for (const n of ["list_cost_centers", "reorder", "place_order", "get_checkout_options", "set_checkout_details", "list_orders", "add_to_cart"]) assert.ok(names.includes(n), n);
    for (const n of ["list_coupons", "watch_product"]) assert.ok(!names.includes(n), n);
    assert.equal(new Set(names).size, names.length, "no duplicate tool names");
    assert.match(tools.find((t) => t.name === "place_order")!.description, /cost centre/);
    const b2c = createTools(testConfig(occ, { siteChannel: "b2c" }));
    assert.match(b2c.find((t) => t.name === "place_order")!.description, /payment/);
    assert.ok(!b2c.some((t) => t.name === "reorder" || t.name === "list_cost_centers"));
  });

  it("binds the B2B session to the buyer (orgUsers) so Confirm works over the API", async () => {
    const app = await startApp(
      occ,
      (_p, call) => {
        if (call === 0) return { tools: [{ name: "add_to_cart", input: { code: "1981415" } }] };
        if (call === 1) return { tools: [{ name: "set_checkout_details", input: {} }] };
        if (call === 2) return { tools: [{ name: "place_order", input: {} }] };
        return { text: "Review the card and press Confirm." };
      },
      { siteChannel: "b2b" },
      0,
      [...catalogTools, ...B2B_TOOLS],
    );
    const sse = async (path: string, body: unknown, token: string) => {
      const res = await fetch(`${app.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      return { status: res.status, events: (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown }) };
    };
    try {
      const turn = await sse("/api/chat", { message: "order one BP-511A on account" }, "buyer-a");
      const sessionId = turn.events.find((e) => e.type === "session")!.sessionId as string;
      const card = turn.events.find((e) => e.type === "ui" && (e.block as { type: string }).type === "confirm")!.block as { id: string };
      assert.equal((await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" }, "buyer-b")).status, 403, "another buyer");
      const done = await sse("/api/confirm", { sessionId, confirmationId: card.id, decision: "confirm" }, "buyer-a");
      assert.equal(done.status, 200);
      assert.match(done.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), /on your company account/);
    } finally {
      await app.close();
    }
  });
});
