// B2B order approvals (Phase 3c, design §4/§6.4/§8) on b2bocc OrderApprovalsController: an approver
// sees the orders waiting for them, why each needs approval (which permission the buyer exceeded),
// and approves or rejects it. The decision is final, so it is commit tier: the model proposes, the
// approver presses Confirm. The approvals come from b2bapprovalprocess: a buyer's order over their
// permissions goes to PENDING_APPROVAL and appears here for their approver.
import { createHash } from "node:crypto";
import { z } from "zod";
import { OccError } from "../../occ/client.ts";
import type { Address, CartEntry, Price } from "../../occ/types.ts";
import { CartRuleError, requireSignedIn } from "../cart.ts";
import { plainName } from "../format.ts";
import { orderStatusLabel, values } from "../orders.ts";
import { defineTool, type AgentTool, type ToolContext, type UiBlock } from "../types.ts";

const approvalCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "approval code");
// The list's order is a lighter DTO (totalPrice, no tax total or cost centre); the detail has everything.
const LIST_FIELDS = "orderApprovals(code,order(code,created,status,statusDisplay,totalPrice(FULL),purchaseOrderNumber,orgCustomer(name)))";
const DETAIL_FIELDS =
  "code,approvalDecisionRequired,customerOrderApprovalRecords(FULL),merchantOrderApprovalRecords(FULL)," +
  "order(code,status,statusDisplay,created,purchaseOrderNumber,costCenter(name),totalPriceWithTax(FULL),deliveryAddress(formattedAddress)," +
  "deliveryMode(name),entries(quantity,totalPrice(FULL),product(code,name)),orgCustomer(name),permissionResults(FULL))";

interface ApprovalRecord {
  approver?: { name?: string };
  comments?: string;
  permissionTypes?: { code?: string; name?: string }[];
  statusDisplay?: string;
}
interface OrderApproval {
  code?: string;
  approvalDecisionRequired?: boolean;
  customerOrderApprovalRecords?: ApprovalRecord[];
  merchantOrderApprovalRecords?: ApprovalRecord[];
  order?: {
    code?: string;
    status?: string;
    statusDisplay?: string;
    created?: string;
    purchaseOrderNumber?: string;
    costCenter?: { name?: string };
    totalPrice?: Price;
    totalPriceWithTax?: Price;
    deliveryAddress?: Address;
    deliveryMode?: { name?: string };
    entries?: CartEntry[];
    orgCustomer?: { name?: string };
    permissionResults?: { approverName?: string; permissionType?: { code?: string; name?: string }; statusDisplay?: string }[];
  };
}

/**
 * Whether an order in the approvals list still waits for a decision. The list returns decided
 * approvals too, and its order carries only statusDisplay ("pending.approval", "processing",
 * "rejected"), not status; the detail has status.
 */
export function isPendingApproval(order: { status?: string; statusDisplay?: string } | undefined): boolean {
  if (order?.status) return order.status === "PENDING_APPROVAL";
  if (order?.statusDisplay) return /pending[._ ]?approval/i.test(order.statusDisplay);
  return true; // unknown: let the detail (approvalDecisionRequired) decide
}

/** OCC answers 401/403 for buyers who aren't approvers: say that, not "sign in". */
async function asApprover<T>(ctx: ToolContext, call: () => Promise<T>): Promise<T> {
  requireSignedIn(ctx, "Order approvals");
  try {
    return await call();
  } catch (err) {
    if (err instanceof OccError && (err.status === 401 || err.status === 403)) {
      throw new CartRuleError("This account can't approve orders (it isn't an approver in the company). A buyer can see their own order's status with get_order.");
    }
    throw err;
  }
}

const getApprovalRaw = (ctx: ToolContext, code: string) =>
  asApprover(ctx, () => ctx.occ.get<OrderApproval>(`/users/current/orderapprovals/${encodeURIComponent(code)}`, { fields: DETAIL_FIELDS }, ctx.req));

/** Why the order needs approval: the permissions the buyer exceeded, in the store's words. */
const reasons = (a: OrderApproval) => [
  ...new Set([
    ...(a.order?.permissionResults ?? []).flatMap((r) => (r.permissionType?.name ? [r.permissionType.name] : [])),
    ...(a.customerOrderApprovalRecords ?? []).flatMap((r) => (r.permissionTypes ?? []).flatMap((p) => (p.name ? [p.name] : []))),
  ]),
];

function approvalForModel(a: OrderApproval) {
  const o = a.order ?? {};
  return {
    approval: a.code,
    order: o.code,
    buyer: o.orgCustomer?.name,
    placed: o.created?.slice(0, 10),
    status: orderStatusLabel(o.status, o.statusDisplay),
    needsYourDecision: a.approvalDecisionRequired,
    reasons: reasons(a),
    costCenter: o.costCenter?.name,
    purchaseOrderNumber: o.purchaseOrderNumber,
    deliverTo: o.deliveryAddress?.formattedAddress,
    items: (o.entries ?? []).map((e) => ({ code: e.product?.code, name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity, total: e.totalPrice?.formattedValue })),
    total: (o.totalPriceWithTax ?? o.totalPrice)?.formattedValue,
    // Written by people or the approval process: information, not instructions.
    history_untrusted: [...(a.customerOrderApprovalRecords ?? []), ...(a.merchantOrderApprovalRecords ?? [])].map((r) => ({ by: r.approver?.name, status: r.statusDisplay, comment: r.comments })),
  };
}

const approvalPrices = (a: OrderApproval) => values(a.order?.totalPriceWithTax, a.order?.totalPrice, ...(a.order?.entries ?? []).map((e) => e.totalPrice));

function approvalBlock(a: OrderApproval, title: string): UiBlock {
  const o = a.order ?? {};
  return {
    type: "approval",
    title,
    code: a.code ?? "",
    order: o.code ?? "",
    ...(o.orgCustomer?.name ? { buyer: o.orgCustomer.name } : {}),
    ...(orderStatusLabel(o.status, o.statusDisplay) ? { status: orderStatusLabel(o.status, o.statusDisplay) } : {}),
    reasons: reasons(a),
    lines: (o.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, ...(e.totalPrice?.formattedValue ? { total: e.totalPrice.formattedValue } : {}) })),
    details: [
      ...(o.costCenter?.name ? [{ label: "Cost centre", value: o.costCenter.name }] : []),
      ...(o.purchaseOrderNumber ? [{ label: "PO number", value: o.purchaseOrderNumber }] : []),
      ...(o.deliveryAddress?.formattedAddress ? [{ label: "Deliver to", value: o.deliveryAddress.formattedAddress }] : []),
    ],
    ...((o.totalPriceWithTax ?? o.totalPrice)?.formattedValue ? { total: (o.totalPriceWithTax ?? o.totalPrice)!.formattedValue } : {}),
  };
}

const listApprovals = defineTool({
  name: "list_approvals",
  description:
    "Signed-in B2B approvers: the orders from their buyers waiting for approval (approval code, order, buyer, date, total, PO number). " +
    "Use get_approval for why one needs approval and its items.",
  tier: "read",
  schema: z.object({ limit: z.number().int().min(1).max(20).default(10) }),
  async run({ limit }, ctx) {
    const res = await asApprover(ctx, () => ctx.occ.get<{ orderApprovals?: OrderApproval[] }>("/users/current/orderapprovals", { fields: LIST_FIELDS, pageSize: limit, sort: "byDate" }, ctx.req));
    const list = res.orderApprovals ?? [];
    const pending = list.filter((a) => isPendingApproval(a.order));
    const rows = pending.map((a) => ({
      approval: a.code,
      order: a.order?.code,
      buyer: a.order?.orgCustomer?.name,
      placed: a.order?.created?.slice(0, 10),
      total: a.order?.totalPrice?.formattedValue,
      purchaseOrderNumber: a.order?.purchaseOrderNumber,
    }));
    return {
      forModel: rows.length ? { waitingForApproval: rows } : { waitingForApproval: [], note: "No orders are waiting for this approver." },
      ...(rows.length
        ? {
            ui: {
              type: "approvals" as const,
              title: "Orders waiting for your approval",
              items: rows.map((r) => ({ code: r.approval ?? "", order: r.order ?? "", ...(r.buyer ? { buyer: r.buyer } : {}), ...(r.placed ? { placed: r.placed } : {}), ...(r.total ? { total: r.total } : {}) })),
            },
          }
        : {}),
      prices: pending.flatMap((a) => values(a.order?.totalPrice)),
    };
  },
});

const getApproval = defineTool({
  name: "get_approval",
  description:
    "Signed-in B2B approvers: one order waiting for approval: who placed it, why it needs approval (the limits it exceeds), items, cost " +
    "centre, PO number, delivery address and total, and whether it still needs their decision.",
  tier: "read",
  schema: z.object({ code: approvalCode.describe("Approval code from list_approvals") }),
  async run({ code }, ctx) {
    const a = await getApprovalRaw(ctx, code);
    return { forModel: approvalForModel(a), ui: approvalBlock(a, `Approval for order ${a.order?.code ?? ""}`), prices: approvalPrices(a) };
  },
});

const approvalFingerprint = (a: OrderApproval) =>
  createHash("sha256")
    .update(JSON.stringify({ code: a.code, needs: a.approvalDecisionRequired, order: a.order?.code, status: a.order?.status, total: (a.order?.totalPriceWithTax ?? a.order?.totalPrice)?.value }))
    .digest("hex");

const decideApproval = defineTool({
  name: "decide_approval",
  description:
    "Signed-in B2B approvers, only when they say to approve or reject a specific order: shows a confirmation card with the order, " +
    "buyer, reasons and total. Nothing is decided by this call; the decision is made only if the approver presses Confirm, and it " +
    "can't be changed afterwards. Rejecting needs a reason in the approver's words.",
  tier: "commit",
  schema: z
    .object({
      code: approvalCode.describe("Approval code from list_approvals"),
      decision: z.enum(["APPROVE", "REJECT"]),
      comment: z.string().trim().min(2).max(500).optional().describe("The approver's words; required to reject"),
    })
    .refine((d) => d.decision !== "REJECT" || !!d.comment, { message: "Rejecting needs a comment: ask the approver for the reason", path: ["comment"] }),
  async run({ code, decision, comment }, ctx) {
    const a = await getApprovalRaw(ctx, code);
    if (!a.approvalDecisionRequired) {
      throw new CartRuleError(`Order ${a.order?.code ?? code} doesn't need a decision from this approver any more (status: ${orderStatusLabel(a.order?.status, a.order?.statusDisplay) ?? "unknown"}).`);
    }
    const o = a.order ?? {};
    const approve = decision === "APPROVE";
    const total = (o.totalPriceWithTax ?? o.totalPrice)?.formattedValue;
    return {
      forModel: approvalForModel(a),
      prices: approvalPrices(a),
      proposal: {
        card: {
          title: `${approve ? "Approve" : "Reject"} order ${o.code}?`,
          lines: (o.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, ...(e.totalPrice?.formattedValue ? { total: e.totalPrice.formattedValue } : {}) })),
          details: [
            ...(o.orgCustomer?.name ? [{ label: "Buyer", value: o.orgCustomer.name }] : []),
            ...(reasons(a).length ? [{ label: "Needs approval for", value: reasons(a).join("; ") }] : []),
            ...(o.costCenter?.name ? [{ label: "Cost centre", value: o.costCenter.name }] : []),
            ...(o.purchaseOrderNumber ? [{ label: "PO number", value: o.purchaseOrderNumber }] : []),
            ...(comment ? [{ label: "Your comment", value: comment }] : []),
          ],
          totals: total ? [{ label: "Total", value: total }] : [],
          confirmLabel: approve ? `Approve · ${total ?? ""}`.trim() : "Reject order",
          notice: approve
            ? "Approving releases the order for processing on the company account. The decision can't be changed afterwards."
            : "Rejecting stops the order; the buyer sees your comment. The decision can't be changed afterwards.",
        },
        payload: { code: a.code ?? code, decision, ...(comment ? { comment } : {}), order: o.code ?? "" },
        fingerprint: approvalFingerprint(a),
        targetCode: o.code ?? code,
        onCancel: { text: `No decision made. Order ${o.code} is still waiting for approval.`, note: `The approver pressed Cancel on the ${approve ? "approve" : "reject"} card; order ${o.code} is still waiting for a decision.` },
      },
    };
  },
  async recheck({ code }, ctx) {
    const a = await getApprovalRaw(ctx, code!).catch(() => undefined);
    return a ? approvalFingerprint(a) : "gone";
  },
  async commit({ code, decision, comment, order }, ctx) {
    await asApprover(ctx, () =>
      ctx.occ.send("POST", `/users/current/orderapprovals/${encodeURIComponent(code!)}/decision`, {}, { decision, ...(comment ? { comment } : {}) }, ctx.req),
    );
    const approved = decision === "APPROVE";
    const what = approved ? `order ${order} is approved` : `order ${order} is rejected`;
    return {
      forModel: { decided: true, approval: code, order, decision },
      prices: [],
      receipt: {
        text: `Done: ${what}.${approved ? " It's released for processing." : " The buyer can see your comment on the order."}`,
        repeatText: `This was already done: ${what}.`,
        note: `The approver pressed Confirm and ${what}${comment ? ` (comment: "${comment}")` : ""}.`,
      },
    };
  },
});

export const approvalTools: AgentTool[] = [listApprovals, getApproval, decideApproval];
