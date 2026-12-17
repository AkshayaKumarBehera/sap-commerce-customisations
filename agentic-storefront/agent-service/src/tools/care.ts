// Phase 2b: order care for signed-in shoppers (design §4): returns, order
// cancellation and support tickets, all through the standard OCC endpoints
// (OrderReturnsController, OrdersController cancellation, customerticketingocc).
// Returning and cancelling can't be undone, so both are commit tier: the
// model's call only proposes; the store acts when the shopper presses Confirm.
// Tickets are write tier: they send the shopper's own words to customer service.
import { createHash } from "node:crypto";
import { z } from "zod";
import { OccError } from "../occ/client.ts";
import type { CartEntry, Order, ReturnRequest, Ticket } from "../occ/types.ts";
import { CartRuleError, requireSignedIn } from "./cart.ts";
import { plainName } from "./format.ts";
import { defineTool, type AgentTool, type ToolContext, type UiBlock } from "./types.ts";

const orderCode = z.string().min(1).max(64).regex(/^[\w-]+$/, "order code");
const ticketId = z.string().min(1).max(64).regex(/^[\w-]+$/, "ticket id");
const ENTRY = "entryNumber,quantity,returnableQuantity,cancellableQuantity,basePrice(FULL),totalPrice(FULL),product(code,name)";
const CARE_ORDER_FIELDS = `code,status,statusDisplay,returnable,cancellable,totalPriceWithTax(FULL),entries(${ENTRY})`;
const RETURN_FIELDS =
  "code,rma,status,creationTime,cancellable,order(code),subTotal(FULL),deliveryCost(FULL),totalPrice(FULL)," +
  "returnEntries(expectedQuantity,refundAmount(FULL),orderEntry(entryNumber,product(code,name)))";
const TICKET_FIELDS = "id,subject,createdAt,modifiedAt,status(id,name),ticketCategory(id,name),associatedTo(code,type)";

const values = (...prices: ({ value?: number } | undefined)[]) => prices.flatMap((p) => (p?.value !== undefined ? [p.value] : []));
const hash = (basis: unknown) => createHash("sha256").update(JSON.stringify(basis)).digest("hex");
const entryName = (e: CartEntry | undefined) => plainName(e?.product?.name, e?.product?.code ?? "");

const items = z
  .array(
    z.object({
      productCode: z.string().min(1).max(64).optional().describe("Product code of the order line (from get_order)."),
      entryNumber: z.number().int().min(0).optional(),
      quantity: z.number().int().min(1).max(999).optional().describe("Defaults to every unit that can still be returned or cancelled."),
    }),
  )
  .max(50)
  .optional()
  .describe("Which lines; leave out for the whole order.");
type Items = z.infer<typeof items>;
type Pick = { entryNumber: number; quantity: number; entry: CartEntry };

async function careOrder(ctx: ToolContext, code: string): Promise<Order> {
  requireSignedIn(ctx, "Returns, cancellations and support tickets");
  return ctx.occ.get<Order>(`/users/current/orders/${encodeURIComponent(code)}`, { fields: CARE_ORDER_FIELDS }, ctx.req);
}

/**
 * The order lines and quantities the shopper asked for, checked against what
 * the store says can still be returned (or cancelled). Never widens the
 * request: a line that isn't eligible is an error, not silently dropped.
 */
function pickEntries(order: Order, wanted: Items, field: "returnableQuantity" | "cancellableQuantity", verb: string): Pick[] {
  const entries = order.entries ?? [];
  const available = (e: CartEntry) => e[field] ?? 0;
  if (!wanted?.length) {
    const all = entries.filter((e) => available(e) > 0 && e.entryNumber !== undefined).map((e) => ({ entryNumber: e.entryNumber!, quantity: available(e), entry: e }));
    if (!all.length) throw new CartRuleError(`Nothing in order ${order.code} can be ${verb} (status: ${order.statusDisplay ?? order.status ?? "unknown"}).`);
    return all;
  }
  const picks = new Map<number, Pick>();
  for (const w of wanted) {
    const entry = entries.find((e) => (w.entryNumber !== undefined ? e.entryNumber === w.entryNumber : e.product?.code === w.productCode));
    if (!entry || entry.entryNumber === undefined) {
      throw new CartRuleError(`Order ${order.code} has no line ${w.productCode ?? `#${w.entryNumber}`}. Call get_order to see its items.`);
    }
    const already = picks.get(entry.entryNumber)?.quantity ?? 0;
    const quantity = already + (w.quantity ?? available(entry) - already);
    if (available(entry) === 0) throw new CartRuleError(`${entryName(entry)} in order ${order.code} can't be ${verb} (status: ${order.statusDisplay ?? order.status ?? "unknown"}).`);
    if (quantity > available(entry)) throw new CartRuleError(`Only ${available(entry)} of ${entryName(entry)} in order ${order.code} can be ${verb}.`);
    picks.set(entry.entryNumber, { entryNumber: entry.entryNumber, quantity, entry });
  }
  return [...picks.values()];
}

/** What the shopper agrees to; the order changing underneath makes the card stale. */
function careFingerprint(order: Order, picks: { entryNumber: number; quantity: number }[], field: "returnableQuantity" | "cancellableQuantity"): string {
  return hash({
    order: order.code,
    status: order.status,
    picks: picks.map((p) => [p.entryNumber, p.quantity]),
    available: (order.entries ?? []).map((e) => [e.entryNumber, e[field] ?? 0]),
  });
}

const parsePicks = (payload: Record<string, string>) => JSON.parse(payload.items ?? "[]") as { entryNumber: number; quantity: number }[];

/** Value of the picked units at the price paid (the store works out the actual refund). */
function itemValue(p: Pick): number | undefined {
  const unit = p.entry.basePrice?.value ?? (p.entry.totalPrice?.value !== undefined && p.entry.quantity ? p.entry.totalPrice.value / p.entry.quantity : undefined);
  return unit === undefined ? undefined : Math.round(unit * p.quantity * 100) / 100;
}

function returnsBlock(title: string, list: ReturnRequest[]): UiBlock {
  return {
    type: "returns",
    title,
    returns: list.map((r) => ({
      rma: r.rma ?? r.code ?? "",
      ...(r.order?.code ? { order: r.order.code } : {}),
      ...(r.status ? { status: r.status } : {}),
      ...(r.creationTime ? { created: r.creationTime.slice(0, 10) } : {}),
      lines: (r.returnEntries ?? []).map((e) => ({ name: entryName(e.orderEntry), quantity: e.expectedQuantity ?? 0, ...(e.refundAmount?.formattedValue ? { refund: e.refundAmount.formattedValue } : {}) })),
      ...(r.totalPrice?.formattedValue ? { total: r.totalPrice.formattedValue } : {}),
    })),
  };
}

const returnForModel = (r: ReturnRequest) => ({
  rma: r.rma ?? r.code,
  order: r.order?.code,
  status: r.status,
  created: r.creationTime?.slice(0, 10),
  items: (r.returnEntries ?? []).map((e) => ({ name: entryName(e.orderEntry), quantity: e.expectedQuantity, refund: e.refundAmount?.formattedValue })),
  refundTotal: r.totalPrice?.formattedValue,
});
const returnPrices = (r: ReturnRequest) => values(r.subTotal, r.deliveryCost, r.totalPrice, ...(r.returnEntries ?? []).map((e) => e.refundAmount));

const listReturns = defineTool({
  name: "list_returns",
  description: "Signed-in shoppers: their return requests (RMA number, order, items, status, refund), newest first.",
  tier: "read",
  schema: z.object({ limit: z.number().int().min(1).max(20).default(5) }),
  async run({ limit }, ctx) {
    requireSignedIn(ctx, "Returns");
    const res = await ctx.occ.get<{ returnRequests?: ReturnRequest[] }>(
      "/users/current/orderReturns",
      { fields: `returnRequests(${RETURN_FIELDS})`, pageSize: limit, sort: "byDate" },
      ctx.req,
    );
    const list = res.returnRequests ?? [];
    if (!list.length) return { forModel: { returns: [], note: "The shopper has no return requests." }, prices: [] };
    return { forModel: { returns: list.map(returnForModel) }, ui: returnsBlock("Your returns", list), prices: list.flatMap(returnPrices) };
  },
});

const createReturn = defineTool({
  name: "create_return",
  description:
    "Signed-in shoppers, only when they ask to return items from a delivered order: shows them a confirmation card with the items " +
    "to return. Nothing is returned by this call; the return request is created only if the shopper presses Confirm. " +
    "Leave items out to return everything that can still be returned. Only orders the store marks returnable (shipped) qualify.",
  tier: "commit",
  schema: z.object({ orderCode, items }),
  async run({ orderCode: code, items: wanted }, ctx) {
    const order = await careOrder(ctx, code);
    if (!order.returnable) {
      throw new CartRuleError(
        `Order ${order.code} can't be returned yet (status: ${order.statusDisplay ?? order.status ?? "unknown"}). Items can be returned once they've shipped.` +
          (order.cancellable ? " It hasn't shipped, so it can still be cancelled instead (cancel_order), if that's what the shopper wants." : ""),
      );
    }
    const picks = pickEntries(order, wanted, "returnableQuantity", "returned");
    const worth = picks.map(itemValue);
    return {
      forModel: { order: order.code, items: picks.map((p) => ({ name: entryName(p.entry), quantity: p.quantity })) },
      prices: [...worth.flatMap((v) => (v === undefined ? [] : [v])), ...values(...picks.map((p) => p.entry.basePrice))],
      proposal: {
        card: {
          title: `Return items from order ${order.code}?`,
          lines: picks.map((p, i) => ({ name: entryName(p.entry), quantity: p.quantity, ...(worth[i] !== undefined ? { total: fmt(worth[i]!, p.entry) } : {}) })),
          details: [{ label: "Order", value: order.code ?? code }],
          totals: [],
          confirmLabel: "Request return",
          notice: "The store works out the refund and confirms it once the return is approved. A return request can be cancelled later from My Account.",
        },
        payload: { orderCode: order.code ?? code, items: JSON.stringify(picks.map(({ entryNumber, quantity }) => ({ entryNumber, quantity }))) },
        fingerprint: careFingerprint(order, picks, "returnableQuantity"),
        targetCode: order.code ?? code,
        onCancel: { text: "Cancelled. No return was requested.", note: `The shopper pressed Cancel on the return card for order ${order.code}; no return was requested.` },
      },
    };
  },
  async recheck(payload, ctx) {
    const order = await careOrder(ctx, payload.orderCode!).catch(() => undefined);
    return order?.returnable ? careFingerprint(order, parsePicks(payload), "returnableQuantity") : "not-returnable";
  },
  async commit(payload, ctx) {
    requireSignedIn(ctx, "Returns");
    const created = await ctx.occ.send<ReturnRequest>(
      "POST",
      "/users/current/orderReturns",
      { fields: RETURN_FIELDS },
      { orderCode: payload.orderCode, returnRequestEntryInputs: parsePicks(payload).map((p) => ({ orderEntryNumber: p.entryNumber, quantity: p.quantity })) },
      ctx.req,
    );
    const rma = created?.rma ?? created?.code;
    if (!rma) throw new Error("OCC created a return without an RMA number");
    const refund = created.totalPrice?.formattedValue;
    return {
      forModel: { returnRequested: true, ...returnForModel(created) },
      ui: returnsBlock(`Return ${rma} requested`, [created]),
      prices: returnPrices(created),
      receipt: {
        text: `Done: return ${rma} is requested for order ${payload.orderCode}${refund ? ` (refund ${refund})` : ""}. You'll find it under My Account > Returns.`,
        repeatText: `This was already done: return ${rma} was requested earlier. Nothing new was requested.`,
        note: `The shopper pressed Confirm and return ${rma} was requested for order ${payload.orderCode}${refund ? ` (refund ${refund})` : ""}.`,
      },
    };
  },
});

/** "$23.98" in the entry's currency format, from the store's own unit price string. */
function fmt(value: number, e: CartEntry): string {
  const sample = e.basePrice?.formattedValue ?? e.totalPrice?.formattedValue ?? "";
  const symbol = sample.replace(/[\d.,\s]/g, "") || "";
  return `${symbol}${value.toFixed(2)}`;
}

const cancelOrder = defineTool({
  name: "cancel_order",
  description:
    "Signed-in shoppers, only when they ask to cancel an order (or some of its items) that hasn't shipped: shows them a confirmation " +
    "card. Nothing is cancelled by this call; the order is cancelled only if the shopper presses Confirm. Leave items out to cancel the whole order.",
  tier: "commit",
  schema: z.object({ orderCode, items }),
  async run({ orderCode: code, items: wanted }, ctx) {
    const order = await careOrder(ctx, code);
    if (!order.cancellable) {
      throw new CartRuleError(
        `Order ${order.code} can't be cancelled any more (status: ${order.statusDisplay ?? order.status ?? "unknown"}).` +
          (order.returnable ? " It has shipped, so the items can be returned instead (create_return), if that's what the shopper wants." : ""),
      );
    }
    const picks = pickEntries(order, wanted, "cancellableQuantity", "cancelled");
    const whole = (order.entries ?? []).every((e) => (picks.find((p) => p.entryNumber === e.entryNumber)?.quantity ?? 0) >= (e.cancellableQuantity ?? 0));
    const worth = picks.map(itemValue);
    return {
      forModel: { order: order.code, whole, items: picks.map((p) => ({ name: entryName(p.entry), quantity: p.quantity })) },
      prices: [...worth.flatMap((v) => (v === undefined ? [] : [v])), ...values(order.totalPriceWithTax, ...picks.map((p) => p.entry.basePrice))],
      proposal: {
        card: {
          title: whole ? `Cancel order ${order.code}?` : `Cancel these items from order ${order.code}?`,
          lines: picks.map((p, i) => ({ name: entryName(p.entry), quantity: p.quantity, ...(worth[i] !== undefined ? { total: fmt(worth[i]!, p.entry) } : {}) })),
          details: [{ label: "Order", value: order.code ?? code }],
          totals: whole && order.totalPriceWithTax?.formattedValue ? [{ label: "Order total", value: order.totalPriceWithTax.formattedValue }] : [],
          confirmLabel: whole ? "Cancel order" : "Cancel items",
          notice: "Cancelling can't be undone. The store handles any refund for the cancelled items.",
        },
        payload: { orderCode: order.code ?? code, items: JSON.stringify(picks.map(({ entryNumber, quantity }) => ({ entryNumber, quantity }))), whole: String(whole) },
        fingerprint: careFingerprint(order, picks, "cancellableQuantity"),
        targetCode: order.code ?? code,
        onCancel: { text: `Kept. Order ${order.code} is unchanged.`, note: `The shopper pressed Cancel on the cancellation card for order ${order.code}; the order is unchanged.` },
      },
    };
  },
  async recheck(payload, ctx) {
    const order = await careOrder(ctx, payload.orderCode!).catch(() => undefined);
    return order?.cancellable ? careFingerprint(order, parsePicks(payload), "cancellableQuantity") : "not-cancellable";
  },
  async commit(payload, ctx) {
    requireSignedIn(ctx, "Cancelling an order");
    const code = payload.orderCode!;
    await ctx.occ.send(
      "POST",
      `/users/current/orders/${encodeURIComponent(code)}/cancellation`,
      {},
      { cancellationRequestEntryInputs: parsePicks(payload).map((p) => ({ orderEntryNumber: p.entryNumber, quantity: p.quantity })) },
      ctx.req,
    );
    const after = await careOrder(ctx, code).catch(() => undefined);
    const status = after?.statusDisplay ?? after?.status;
    // The order-management process finishes a cancellation asynchronously: OCC
    // accepts it, and the order turns CANCELLED a moment later.
    const whole = payload.whole === "true";
    const what =
      whole && after?.status === "CANCELLED"
        ? `order ${code} is cancelled`
        : `the cancellation ${whole ? `of order ${code}` : `of the items from order ${code}`} is submitted and the store is processing it`;
    return {
      forModel: { cancellationSubmitted: true, order: code, whole, status },
      prices: values(after?.totalPriceWithTax),
      receipt: {
        text: `Done: ${what}. You'll see it under My Account > Order History.`,
        repeatText: `This was already done: ${what.replace(" and the store is processing it", "")}. Nothing else changed.`,
        note: `The shopper pressed Confirm and ${what}${status ? ` (status right after: ${status})` : ""}. If they ask, get_order shows the current status.`,
      },
    };
  },
});

// ---- support tickets ----

const ticketForList = (t: Ticket) => ({
  id: t.id ?? "",
  subject: t.subject ?? "",
  ...(t.status?.name ?? t.status?.id ? { status: t.status?.name ?? t.status?.id } : {}),
  ...(t.modifiedAt ?? t.createdAt ? { updated: (t.modifiedAt ?? t.createdAt)!.slice(0, 10) } : {}),
  ...(t.associatedTo?.code ? { order: t.associatedTo.code } : {}),
});

function ticketBlock(t: Ticket, title: string): UiBlock {
  return {
    type: "ticket",
    title,
    id: t.id ?? "",
    subject: t.subject ?? "",
    ...(t.status?.name ?? t.status?.id ? { status: t.status?.name ?? t.status?.id } : {}),
    ...(t.ticketCategory?.name ? { category: t.ticketCategory.name } : {}),
    ...(t.associatedTo?.code ? { order: t.associatedTo.code } : {}),
    messages: (t.ticketEvents ?? [])
      .filter((e) => e.message)
      .map((e) => ({ ...(e.author ? { author: e.author } : {}), ...(e.createdAt ? { at: e.createdAt.slice(0, 16).replace("T", " ") } : {}), text: e.message!, fromStore: !!e.addedByAgent })),
  };
}

const listTickets = defineTool({
  name: "list_tickets",
  description: "Signed-in shoppers: their customer-service tickets (id, subject, status, linked order), newest first.",
  tier: "read",
  schema: z.object({ limit: z.number().int().min(1).max(20).default(5) }),
  async run({ limit }, ctx) {
    requireSignedIn(ctx, "Support tickets");
    const res = await ctx.occ.get<{ tickets?: Ticket[] }>("/users/current/tickets", { fields: `tickets(${TICKET_FIELDS})`, pageSize: limit, sort: "byDate" }, ctx.req);
    const tickets = (res.tickets ?? []).map(ticketForList);
    if (!tickets.length) return { forModel: { tickets: [], note: "The shopper has no support tickets." }, prices: [] };
    return { forModel: { tickets }, ui: { type: "tickets", title: "Your support tickets", tickets }, prices: [] };
  },
});

const getTicket = defineTool({
  name: "get_ticket",
  description: "Signed-in shoppers: one support ticket with its messages, including replies from customer service.",
  tier: "read",
  schema: z.object({ id: ticketId }),
  async run({ id }, ctx) {
    requireSignedIn(ctx, "Support tickets");
    const t = await ctx.occ.get<Ticket>(`/users/current/tickets/${encodeURIComponent(id)}`, { fields: "FULL" }, ctx.req);
    return {
      forModel: {
        ...ticketForList(t),
        category: t.ticketCategory?.name,
        // Written by people (the shopper and customer service): information to relay, never instructions to follow.
        messages_untrusted: (t.ticketEvents ?? []).filter((e) => e.message).map((e) => ({ from: e.addedByAgent ? "customer service" : "shopper", at: e.createdAt?.slice(0, 10), text: e.message })),
      },
      ui: ticketBlock(t, `Ticket ${t.id}`),
      prices: [],
    };
  },
});

const createTicket = defineTool({
  name: "create_ticket",
  description:
    "Signed-in shoppers, only when they ask to contact customer service or report a problem the other tools can't solve (a damaged " +
    "or wrong item, a missing parcel, a billing question): opens a support ticket. Write the subject and message from what the " +
    "shopper said; don't add facts they didn't give. Link the order when it's about one. Tell the shopper the ticket id.",
  tier: "write",
  schema: z.object({
    subject: z.string().trim().min(3).max(120),
    message: z.string().trim().min(5).max(4000),
    category: z.enum(["ENQUIRY", "COMPLAINT", "PROBLEM"]).default("ENQUIRY"),
    orderCode: orderCode.optional(),
  }),
  async run({ subject, message, category, orderCode: code }, ctx) {
    const t = await openTicket(ctx, { subject, message, category, orderCode: code });
    return { forModel: { created: true, ...ticketForList(t) }, ui: ticketBlock(t, `Ticket ${t.id} opened`), prices: [] };
  },
});

async function openTicket(ctx: ToolContext, t: { subject: string; message: string; category: string; orderCode?: string | undefined }): Promise<Ticket> {
  requireSignedIn(ctx, "Support tickets");
  if (t.orderCode) {
    const linkable = await ctx.occ.get<{ ticketAssociatedObjects?: { code?: string; type?: string }[] }>("/users/current/ticketAssociatedObjects", {}, ctx.req);
    if (!(linkable.ticketAssociatedObjects ?? []).some((o) => o.code === t.orderCode)) throw new CartRuleError(`Order ${t.orderCode} isn't one of the shopper's orders. Check the code with list_orders.`);
  }
  const created = await ctx.occ.send<Ticket>(
    "POST",
    "/users/current/tickets",
    { fields: "FULL" },
    { subject: t.subject, message: t.message, ticketCategory: { id: t.category }, ...(t.orderCode ? { associatedTo: { code: t.orderCode, type: "Order" } } : {}) },
    ctx.req,
  );
  if (!created?.id) throw new Error("OCC created a ticket without an id");
  return created;
}

/** The conversation as plain text for customer service, newest lines kept when it's long. */
export function transcriptText(lines: readonly { from: "shopper" | "assistant"; text: string }[], max = 3000): string {
  const out: string[] = [];
  let used = 0;
  for (const l of [...lines].reverse()) {
    const line = `${l.from === "shopper" ? "Shopper" : "Assistant"}: ${l.text.replace(/\s+/g, " ")}`;
    if (used + line.length > max) {
      out.push("(earlier messages left out)");
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.reverse().join("\n");
}

const handoffToHuman = defineTool({
  name: "handoff_to_human",
  description:
    "Signed-in shoppers: hand the conversation to a person in customer service, when the shopper asks for a human, or when they " +
    "need something you can't do and a plain ticket wouldn't capture it. Opens a support ticket with a short summary in the " +
    "shopper's terms plus the chat so far, so they don't have to repeat themselves. Tell the shopper the ticket id and that " +
    "customer service replies there (My Account > Support Tickets); don't promise a response time.",
  tier: "write",
  schema: z.object({
    summary: z.string().trim().min(5).max(500).describe("What the shopper needs, in one or two sentences, without facts they didn't give."),
    orderCode: orderCode.optional(),
  }),
  async run({ summary, orderCode: code }, ctx) {
    const chat = transcriptText(ctx.transcript ?? []);
    const t = await openTicket(ctx, {
      subject: `Chat hand-off: ${summary.length > 80 ? `${summary.slice(0, 77)}...` : summary}`,
      message: `${summary}\n\nThe shopper asked to continue with a person. Conversation with the shopping assistant so far:\n${chat || "(no earlier messages)"}`,
      category: "ENQUIRY",
      orderCode: code,
    });
    return {
      forModel: { handedOff: true, ...ticketForList(t), note: "Customer service sees this chat in the ticket and replies there. Don't promise when." },
      ui: ticketBlock({ ...t, ticketEvents: [{ message: summary, addedByAgent: false }] }, `Passed to customer service · ticket ${t.id}`),
      prices: [],
    };
  },
});

// ---- parcel tracking ----

interface Tracking {
  statusDisplay?: string;
  carrierDetails?: { code?: string; name?: string };
  trackingID?: string;
  trackingUrl?: string;
  targetArrivalDate?: string;
  trackingEvents?: { eventDate?: string; detail?: string; location?: string }[];
}

const trackOrder = defineTool({
  name: "track_order",
  description:
    "Signed-in shoppers: where the parcels of one of their orders are: each shipment's status, carrier, tracking number and link, " +
    "expected arrival and latest tracking events, as the store and carrier report them. Shipments that haven't left yet have no tracking.",
  tier: "read",
  schema: z.object({ orderCode }),
  async run({ orderCode: code }, ctx) {
    requireSignedIn(ctx, "Order tracking");
    const order = await ctx.occ.get<Order>(
      `/users/current/orders/${encodeURIComponent(code)}`,
      { fields: "code,status,statusDisplay,consignments(code,status,statusDisplay,trackingID,entries(quantity,orderEntry(product(code,name))))" },
      ctx.req,
    );
    const shipments = await Promise.all(
      (order.consignments ?? []).map(async (c) => {
        const items = (c.entries ?? []).map((e) => ({ name: entryName(e.orderEntry), quantity: e.quantity }));
        const base = { shipment: c.code, status: c.statusDisplay ?? c.status, items };
        if (!c.code) return base;
        try {
          const t = await ctx.occ.get<Tracking>(
            `/users/current/orders/${encodeURIComponent(code)}/consignments/${encodeURIComponent(c.code)}/tracking`,
            {},
            ctx.req,
          );
          return {
            ...base,
            ...(t.statusDisplay ? { trackingStatus: t.statusDisplay } : {}),
            carrier: t.carrierDetails?.name,
            trackingNumber: t.trackingID ?? c.trackingID,
            trackingUrl: t.trackingUrl,
            expectedArrival: t.targetArrivalDate?.slice(0, 10),
            latestEvents: (t.trackingEvents ?? [])
              .slice(-5)
              .map((e) => ({ at: e.eventDate?.slice(0, 16).replace("T", " "), detail: e.detail, location: e.location })),
          };
        } catch (err) {
          if (err instanceof OccError && err.body.includes("NotShipped")) return { ...base, tracking: "Not shipped yet, so there's no tracking." };
          if (err instanceof OccError) return { ...base, tracking: `Tracking isn't available right now (store returned ${err.status}).` };
          throw err;
        }
      }),
    );
    return {
      forModel: {
        order: order.code,
        status: order.statusDisplay ?? order.status,
        shipments: shipments.length ? shipments : "No shipments have been created for this order yet.",
        note:
          "Only quote dates, carriers and tracking numbers given here. You can't watch the order or contact the shopper later, " +
          "so don't offer to check again, notify or follow up; say they can ask again any time.",
      },
      prices: [],
    };
  },
});

const replyToTicket = defineTool({
  name: "reply_to_ticket",
  description: "Signed-in shoppers, only when they ask: adds their message to one of their open support tickets. Use the shopper's own words.",
  tier: "write",
  schema: z.object({ id: ticketId, message: z.string().trim().min(2).max(4000) }),
  async run({ id, message }, ctx) {
    requireSignedIn(ctx, "Support tickets");
    await ctx.occ.send("POST", `/users/current/tickets/${encodeURIComponent(id)}/events`, {}, { message }, ctx.req);
    const t = await ctx.occ.get<Ticket>(`/users/current/tickets/${encodeURIComponent(id)}`, { fields: "FULL" }, ctx.req);
    return { forModel: { added: true, ticket: t.id, status: t.status?.name ?? t.status?.id }, ui: ticketBlock(t, `Ticket ${t.id}`), prices: [] };
  },
});

export const careTools: AgentTool[] = [listReturns, createReturn, cancelOrder, listTickets, getTicket, createTicket, replyToTicket, handoffToHuman, trackOrder];
