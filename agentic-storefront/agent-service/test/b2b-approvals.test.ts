import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { approvalTools } from "../src/tools/b2b/approvals.ts";
import { b2bCheckoutTools } from "../src/tools/b2b/checkout.ts";
import { cartTools } from "../src/tools/cart.ts";
import { createTools } from "../src/tools/index.ts";
import { orderStatusLabel, orderTools } from "../src/tools/orders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { AuditEntry, CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ, { siteChannel: "b2b" }));
});
after(() => occ.close());

function harness(token: string) {
  const audit: AuditEntry[] = [];
  const registry = new ToolRegistry([...cartTools, ...orderTools, ...b2bCheckoutTools, ...approvalTools], (e) => audit.push(e));
  const cart: CartState = {};
  const confirmations: ConfirmationStore = new Map();
  const ctx: ToolContext = { occ: client, req: { accessToken: token }, cart, sessionId: `s-${token}`, siteChannel: "b2b", customerUid: SHOPPERS[token], confirmations, limits: { maxQtyPerLine: 1000, maxCartValue: 250000 } };
  let n = 0;
  const call = async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
  const confirm = async (r: Awaited<ReturnType<typeof call>>, decision: "confirm" | "cancel" = "confirm") => {
    const ui = r.exec.output?.ui;
    assert.ok(ui?.type === "confirm", `expected a confirmation card, got ${JSON.stringify(r.forModel).slice(0, 200)}`);
    return { card: ui, outcome: await registry.confirm(ui.id, decision, ctx) };
  };
  return { call, confirm, audit };
}

/** The limited buyer places an order over their $50 approval limit; returns its code. */
async function orderOverLimit(): Promise<string> {
  const b = harness("buyer-limit");
  await b.call("add_to_cart", { code: "1981415", quantity: 2 });
  await b.call("set_checkout_details", { purchaseOrderNumber: "PO-BIG" });
  const { outcome } = await b.confirm(await b.call("place_order", {}));
  assert.ok(outcome.status === "done");
  return (outcome.output.forModel as { order: string }).order;
}

const decisions = () => occ.requests.filter((u) => u.pathname.endsWith("/decision")).length;

describe("order approvals", () => {
  it("words order statuses plainly, including raw approval keys", () => {
    assert.equal(orderStatusLabel("PENDING_APPROVAL", "pending.approval"), "Waiting for approval");
    assert.equal(orderStatusLabel("REJECTED", "rejected"), "Rejected by the approver");
    assert.equal(orderStatusLabel("CREATED", "processing"), "processing");
    assert.equal(orderStatusLabel("ON_VALIDATION", "on.validation"), "On validation");
  });

  it("the buyer's receipt says the order waits for approval (status re-read after placing)", async () => {
    const b = harness("buyer-limit");
    await b.call("add_to_cart", { code: "1981415", quantity: 2 });
    await b.call("set_checkout_details", {});
    const { outcome } = await b.confirm(await b.call("place_order", {}));
    assert.ok(outcome.status === "done");
    assert.equal((outcome.output.forModel as { awaitingApproval: boolean }).awaitingApproval, true);
    assert.match(outcome.output.receipt!.text, /waits for your approver/);
    const order = (outcome.output.forModel as { order: string }).order;
    assert.equal((await b.call("get_order", { code: order })).forModel.status, "Waiting for approval");
  });

  it("the approver sees it with the reason, and approves it only on Confirm", async () => {
    const order = await orderOverLimit();
    const a = harness("approver-a");
    const list = await a.call("list_approvals", {});
    const row = list.forModel.waitingForApproval.find((r: { order: string }) => r.order === order);
    assert.ok(row, "the order is waiting for this approver");
    assert.equal(list.exec.output?.ui?.type, "approvals");

    const detail = await a.call("get_approval", { code: row.approval });
    assert.deepEqual(detail.forModel.reasons, ["Allowed Order Threshold (per order)"]);
    assert.deepEqual([detail.forModel.buyer, detail.forModel.costCenter, detail.forModel.purchaseOrderNumber, detail.forModel.needsYourDecision], ["Buyer Limit", "Retail", "PO-BIG", true]);
    assert.equal(detail.exec.output?.ui?.type, "approval");

    const before = decisions();
    const proposal = await a.call("decide_approval", { code: row.approval, decision: "APPROVE" });
    assert.equal(decisions(), before, "nothing decided by the proposal");
    const { card, outcome } = await a.confirm(proposal);
    assert.equal(card.title, `Approve order ${order}?`);
    assert.deepEqual(card.details.find((d) => d.label === "Needs approval for"), { label: "Needs approval for", value: "Allowed Order Threshold (per order)" });
    assert.match(card.confirmLabel, /^Approve · \$/);
    assert.ok(outcome.status === "done");
    assert.equal(outcome.output.receipt?.text, `Done: order ${order} is approved. It's released for processing.`);
    assert.equal(decisions() - before, 1, "one decision");
    assert.equal(a.audit.find((x) => x.tool === "decide_approval")?.confirmedByUser, true);

    assert.equal((await harness("buyer-limit").call("get_order", { code: order })).forModel.status, "Approved");
    const after = await a.call("list_approvals", {});
    assert.ok(!JSON.stringify(after.forModel).includes(order), "a decided approval is no longer listed (the list only has statusDisplay)");
    assert.match((await a.call("decide_approval", { code: row.approval, decision: "REJECT", comment: "too late" })).forModel, /doesn't need a decision/);
  });

  it("rejecting needs the approver's reason", async () => {
    const order = await orderOverLimit();
    const a = harness("approver-a");
    const code = `A${order}`;
    assert.match((await a.call("decide_approval", { code, decision: "REJECT" })).forModel, /Rejecting needs a comment/);
    const { card, outcome } = await a.confirm(await a.call("decide_approval", { code, decision: "REJECT", comment: "Over this month's budget; split it." }));
    assert.equal(card.confirmLabel, "Reject order");
    assert.deepEqual(card.details.find((d) => d.label === "Your comment"), { label: "Your comment", value: "Over this month's budget; split it." });
    assert.ok(outcome.status === "done");
    assert.match(outcome.output.receipt!.note, /rejected \(comment: "Over this month's budget; split it\."\)/);
    assert.equal((await harness("buyer-limit").call("get_order", { code: order })).forModel.status, "Rejected by the approver");
  });

  it("refuses a stale card when someone else decided meanwhile", async () => {
    const order = await orderOverLimit();
    const a = harness("approver-a");
    const mine = await a.call("decide_approval", { code: `A${order}`, decision: "APPROVE" });
    const other = harness("approver-a");
    assert.equal((await other.confirm(await other.call("decide_approval", { code: `A${order}`, decision: "REJECT", comment: "no" }))).outcome.status, "done");
    const before = decisions();
    const { outcome } = await a.confirm(mine);
    assert.equal(outcome.status, "refused");
    assert.equal(decisions(), before);
  });

  it("tells a buyer who isn't an approver so, instead of asking them to sign in", async () => {
    const r = await harness("buyer-a").call("list_approvals", {});
    assert.equal(r.error, true);
    assert.match(r.forModel, /can't approve orders/);
  });

  it("approval tools are B2B-only", () => {
    const b2b = createTools(testConfig(occ, { siteChannel: "b2b" })).map((t) => t.name);
    const b2c = createTools(testConfig(occ, { siteChannel: "b2c" })).map((t) => t.name);
    for (const n of ["list_approvals", "get_approval", "decide_approval"]) {
      assert.ok(b2b.includes(n), n);
      assert.ok(!b2c.includes(n), n);
    }
  });
});
