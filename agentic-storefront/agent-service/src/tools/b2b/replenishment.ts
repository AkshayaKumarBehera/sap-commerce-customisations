// B2B replenishment orders (Phase 3b, design §4): schedule the current cart as a recurring order on
// the company account, list schedules, and stop one (b2bocc B2BOrdersController /replenishmentOrders,
// ReplenishmentOrderController). Scheduling places orders automatically from then on, and stopping
// can't be undone, so both are commit tier.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Cart, Price } from "../../occ/types.ts";
import { CartRuleError, requireSignedIn, state } from "../cart.ts";
import { plainName } from "../format.ts";
import { modeLabel, values } from "../orders.ts";
import { defineTool, type AgentTool, type ToolContext, type UiBlock } from "../types.ts";
import { CHECKOUT_FIELDS, checkoutCart, checkoutForModel, checkoutPrices, fingerprint as cartFingerprint, payLabel } from "./checkout.ts";

const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;
const replenishmentCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "replenishment code");
// Only fields the replenishment DTO has: an unknown field fails the response after the schedule exists.
const SCHEDULED_FIELDS = "replenishmentOrderCode,active,firstDate,trigger(displayTimeTable,activationTime),totalPriceWithTax(FULL),purchaseOrderNumber,costCenter(name)";
const LIST_FIELDS =
  "replenishmentOrders(replenishmentOrderCode,active,firstDate,trigger(displayTimeTable,activationTime),totalPriceWithTax(FULL),purchaseOrderNumber,entries(quantity,product(code,name)))";

interface Replenishment {
  replenishmentOrderCode?: string;
  active?: boolean;
  firstDate?: string;
  trigger?: { displayTimeTable?: string; activationTime?: string };
  totalPriceWithTax?: Price;
  purchaseOrderNumber?: string;
  costCenter?: { name?: string };
  entries?: { quantity?: number; product?: { code?: string; name?: string } }[];
}

const schedule = z
  .object({
    frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
    every: z.number().int().min(1).max(30).default(1).describe("Every N days (DAILY) or N weeks (WEEKLY); ignored for MONTHLY"),
    daysOfWeek: z.array(z.enum(DAYS)).min(1).max(7).optional().describe("WEEKLY only: which days"),
    dayOfMonth: z.number().int().min(1).max(31).optional().describe("MONTHLY only: day of the month"),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").describe("First possible order date, YYYY-MM-DD, after today"),
  })
  .superRefine((s, c) => {
    if (s.frequency === "WEEKLY" && !s.daysOfWeek?.length) c.addIssue({ code: "custom", message: "WEEKLY needs daysOfWeek" });
    if (s.frequency === "MONTHLY" && !s.dayOfMonth) c.addIssue({ code: "custom", message: "MONTHLY needs dayOfMonth" });
  });
type Schedule = z.infer<typeof schedule>;

const titleCase = (d: string) => d[0] + d.slice(1).toLowerCase();
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** "Every 2 weeks on Monday and Thursday, from 2026-12-07" (our wording of what is sent to the store). */
export function scheduleLabel(s: Schedule): string {
  const from = `, from ${s.startDate}`;
  if (s.frequency === "DAILY") return `${s.every === 1 ? "Every day" : `Every ${s.every} days`}${from}`;
  if (s.frequency === "WEEKLY") {
    const days = (s.daysOfWeek ?? []).map(titleCase);
    const list = days.length > 1 ? `${days.slice(0, -1).join(", ")} and ${days.at(-1)}` : days[0];
    return `${s.every === 1 ? "Every week" : `Every ${s.every} weeks`} on ${list}${from}`;
  }
  return `Every month on the ${ordinal(s.dayOfMonth!)}${from}`;
}

/** The body OCC expects (ScheduleReplenishmentFormWsDTO). */
function scheduleBody(s: Schedule) {
  return {
    recurrencePeriod: s.frequency,
    // Noon UTC keeps the calendar date the same in the store's timezone.
    replenishmentStartDate: `${s.startDate}T12:00:00+0000`,
    ...(s.frequency === "DAILY" ? { numberOfDays: String(s.every) } : {}),
    ...(s.frequency === "WEEKLY" ? { numberOfWeeks: String(s.every), daysOfWeek: s.daysOfWeek } : {}),
    ...(s.frequency === "MONTHLY" ? { nthDayOfMonth: String(s.dayOfMonth) } : {}),
  };
}

const replenishmentForModel = (r: Replenishment) => ({
  code: r.replenishmentOrderCode,
  active: r.active,
  schedule: r.trigger?.displayTimeTable,
  nextOrder: r.active ? (r.trigger?.activationTime ?? r.firstDate)?.slice(0, 10) : undefined,
  total: r.totalPriceWithTax?.formattedValue,
  purchaseOrderNumber: r.purchaseOrderNumber,
  items: (r.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity })),
});

function replenishmentsBlock(title: string, list: Replenishment[]): UiBlock {
  return {
    type: "replenishments",
    title,
    items: list.map((r) => ({
      code: r.replenishmentOrderCode ?? "",
      active: r.active !== false,
      ...(r.trigger?.displayTimeTable ? { schedule: r.trigger.displayTimeTable } : {}),
      ...(r.active !== false && (r.trigger?.activationTime ?? r.firstDate) ? { next: (r.trigger?.activationTime ?? r.firstDate)!.slice(0, 10) } : {}),
      ...(r.totalPriceWithTax?.formattedValue ? { total: r.totalPriceWithTax.formattedValue } : {}),
    })),
  };
}

const today = () => new Date().toISOString().slice(0, 10);

const scheduleReplenishment = defineTool({
  name: "schedule_replenishment",
  description:
    "Signed-in B2B buyers, only when they ask for a recurring order (\"every Monday\", \"monthly on the 1st\"): shows a confirmation card " +
    "to schedule the current cart as a replenishment order on the company account. Call set_checkout_details first (cost centre, PO, " +
    "address, delivery). Nothing is scheduled by this call; it's scheduled only if the buyer presses Confirm, and then orders are " +
    "placed automatically on that schedule until stopped.",
  tier: "commit",
  schema: schedule,
  async run(input, ctx) {
    if (input.startDate <= today()) throw new CartRuleError(`The start date must be after today (${today()}). Ask the buyer when to start.`);
    const { ref, cart } = await checkoutCart(ctx);
    const missing = [
      cart.paymentType?.code !== "ACCOUNT" && "account payment",
      !cart.costCenter && "cost centre",
      !cart.deliveryAddress && "delivery address",
      !cart.deliveryMode && "delivery mode",
    ].filter(Boolean);
    if (missing.length) throw new CartRuleError(`The cart has no ${missing.join(", ")} yet. Call set_checkout_details first.`);
    const total = (cart.totalPriceWithTax ?? cart.totalPrice)?.formattedValue ?? "";
    const when = scheduleLabel(input);
    return {
      forModel: { ...checkoutForModel(cart), schedule: when },
      prices: checkoutPrices(cart),
      proposal: {
        card: {
          title: "Schedule this replenishment order?",
          lines: (cart.entries ?? []).map((e) => ({ name: plainName(e.product?.name, e.product?.code ?? ""), quantity: e.quantity ?? 0, total: e.totalPrice?.formattedValue })),
          details: [
            { label: "Schedule", value: when },
            { label: "Pay with", value: payLabel(cart) ?? "" },
            { label: "Cost centre", value: cart.costCenter?.name ?? cart.costCenter?.code ?? "" },
            ...(cart.purchaseOrderNumber ? [{ label: "PO number", value: cart.purchaseOrderNumber }] : []),
            { label: "Deliver to", value: cart.deliveryAddress?.formattedAddress ?? "" },
            { label: "Delivery", value: modeLabel(cart.deliveryMode) ?? "" },
          ],
          totals: [{ label: "Each order", value: total }],
          confirmLabel: "Schedule replenishment",
          notice:
            "Orders are then placed automatically on this schedule and charged to your company account, at the prices at the time, until you stop it. Each order accepts the store's terms and conditions.",
        },
        payload: { cartCode: ref.cartId, schedule: JSON.stringify(input) },
        fingerprint: cartFingerprint(cart),
        targetCode: ref.cartId,
        onCancel: { text: "Cancelled. Nothing was scheduled, and your cart is unchanged.", note: "The buyer pressed Cancel on the replenishment card; nothing was scheduled." },
      },
    };
  },
  async recheck({ cartCode }, ctx) {
    const cart = await ctx.occ.get<Cart>(`/users/current/carts/${encodeURIComponent(cartCode!)}`, { fields: CHECKOUT_FIELDS }, ctx.req).catch(() => undefined);
    return cart ? cartFingerprint(cart) : "gone";
  },
  async commit({ cartCode, schedule: raw }, ctx) {
    requireSignedIn(ctx, "Replenishment orders");
    const s = schedule.parse(JSON.parse(raw!));
    const r = await ctx.occ.send<Replenishment>(
      "POST",
      "/orgUsers/current/replenishmentOrders",
      { cartId: cartCode, termsChecked: "true", fields: SCHEDULED_FIELDS },
      scheduleBody(s),
      ctx.req,
    );
    if (!r?.replenishmentOrderCode) throw new Error("OCC scheduled a replenishment without a code");
    if (ctx.cart?.ref?.cartId === cartCode) state(ctx).ref = undefined; // the cart became the schedule
    const code = r.replenishmentOrderCode;
    const first = (r.trigger?.activationTime ?? r.firstDate)?.slice(0, 10);
    const timetable = r.trigger?.displayTimeTable ?? scheduleLabel(s);
    return {
      forModel: { scheduled: true, ...replenishmentForModel(r) },
      ui: replenishmentsBlock(`Replenishment ${code} scheduled`, [r]),
      prices: values(r.totalPriceWithTax),
      cartChanged: { userId: "current", cartId: cartCode!, totalUnits: 0 },
      receipt: {
        text: `Done: replenishment order ${code} is scheduled (${timetable}${first ? `, first order ${first}` : ""}). You'll find it under My Account > Replenishment Orders.`,
        repeatText: `This was already done: replenishment order ${code} was scheduled earlier. Nothing new was scheduled.`,
        note: `The buyer pressed Confirm and replenishment order ${code} was scheduled (${timetable}${first ? `, first order ${first}` : ""}); the cart is now empty.`,
      },
    };
  },
});

const listReplenishments = defineTool({
  name: "list_replenishments",
  description: "Signed-in B2B buyers: their replenishment (recurring) orders: code, schedule, next order date, items, total per order, active or stopped.",
  tier: "read",
  schema: z.object({}),
  async run(_input, ctx) {
    requireSignedIn(ctx, "Replenishment orders");
    const res = await ctx.occ.get<{ replenishmentOrders?: Replenishment[] }>("/users/current/replenishmentOrders", { fields: LIST_FIELDS, pageSize: 20 }, ctx.req);
    const list = res.replenishmentOrders ?? [];
    if (!list.length) return { forModel: { replenishments: [], note: "The buyer has no replenishment orders." }, prices: [] };
    return { forModel: { replenishments: list.map(replenishmentForModel) }, ui: replenishmentsBlock("Your replenishment orders", list), prices: list.flatMap((r) => values(r.totalPriceWithTax)) };
  },
});

const replenishmentFingerprint = (r: Replenishment) => createHash("sha256").update(JSON.stringify({ code: r.replenishmentOrderCode, active: r.active })).digest("hex");
const getReplenishment = (ctx: ToolContext, code: string) =>
  ctx.occ.get<Replenishment>(`/users/current/replenishmentOrders/${encodeURIComponent(code)}`, { fields: SCHEDULED_FIELDS.replace(",costCenter(name)", "") }, ctx.req);

const cancelReplenishment = defineTool({
  name: "cancel_replenishment",
  description:
    "Signed-in B2B buyers, only when they ask to stop a replenishment (recurring) order: shows a confirmation card. Nothing changes by " +
    "this call; it's stopped only if the buyer presses Confirm, and that can't be undone. Orders already placed aren't affected.",
  tier: "commit",
  schema: z.object({ code: replenishmentCode }),
  async run({ code }, ctx) {
    requireSignedIn(ctx, "Replenishment orders");
    const r = await getReplenishment(ctx, code);
    if (r.active === false) throw new CartRuleError(`Replenishment order ${code} is already stopped.`);
    return {
      forModel: replenishmentForModel(r),
      prices: values(r.totalPriceWithTax),
      proposal: {
        card: {
          title: `Stop replenishment order ${code}?`,
          lines: [],
          details: [
            ...(r.trigger?.displayTimeTable ? [{ label: "Schedule", value: r.trigger.displayTimeTable }] : []),
            ...((r.trigger?.activationTime ?? r.firstDate) ? [{ label: "Next order", value: (r.trigger?.activationTime ?? r.firstDate)!.slice(0, 10) }] : []),
          ],
          totals: r.totalPriceWithTax?.formattedValue ? [{ label: "Each order", value: r.totalPriceWithTax.formattedValue }] : [],
          confirmLabel: "Stop replenishment",
          notice: "No more orders are placed from it. Orders already placed aren't affected. This can't be undone.",
        },
        payload: { code },
        fingerprint: replenishmentFingerprint(r),
        targetCode: code,
        onCancel: { text: `Kept. Replenishment order ${code} is still active.`, note: `The buyer pressed Cancel on the stop card; replenishment order ${code} is still active.` },
      },
    };
  },
  async recheck({ code }, ctx) {
    const r = await getReplenishment(ctx, code!).catch(() => undefined);
    return r ? replenishmentFingerprint(r) : "gone";
  },
  async commit({ code }, ctx) {
    requireSignedIn(ctx, "Replenishment orders");
    const r = await ctx.occ.send<Replenishment>("PATCH", `/users/current/replenishmentOrders/${encodeURIComponent(code!)}`, { fields: "replenishmentOrderCode,active" }, undefined, ctx.req);
    if (r?.active !== false) throw new Error(`replenishment ${code} is still active after the cancel request`);
    return {
      forModel: { stopped: true, code },
      prices: [],
      receipt: {
        text: `Done: replenishment order ${code} is stopped. No more orders will be placed from it.`,
        repeatText: `This was already done: replenishment order ${code} was stopped earlier.`,
        note: `The buyer pressed Confirm and replenishment order ${code} was stopped.`,
      },
    };
  },
});

export const replenishmentTools: AgentTool[] = [scheduleReplenishment, listReplenishments, cancelReplenishment];
