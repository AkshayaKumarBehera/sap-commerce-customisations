import type { z } from "zod";
import type { OccClient, OccRequestContext } from "../occ/client.ts";

/** Card data rendered by the panel. Every price here comes straight from OCC. */
export interface ProductCard {
  code: string;
  name: string;
  price?: string;
  image?: string;
  stockStatus?: string;
  rating?: number;
  reviews?: number;
}

/** Structured blocks the panel renders with its own components (generative UI). */
export type UiBlock =
  /** `slot`: a later block with the same slot in the same turn replaces this one (refined searches). */
  | { type: "product_list"; title?: string; slot?: string; products: ProductCard[] }
  | { type: "product_detail"; product: ProductCard; specs: { name: string; value: string }[] }
  | { type: "comparison"; products: ProductCard[]; rows: { attribute: string; values: string[] }[] }
  | { type: "stores"; title?: string; stores: { name: string; address?: string; distance?: string; stockStatus?: string; stockLevel?: number }[] }
  /** The shopper's cart after a change (or when asked to show it). `changed` marks the entries this call touched. */
  | {
      type: "cart";
      title: string;
      entries: { entryNumber: number; product: ProductCard; quantity: number; unitPrice?: string; total?: string; changed?: boolean }[];
      subtotal?: string;
      discounts?: string;
      total?: string;
      promotions: string[];
      potentialPromotions: string[];
    }
  /**
   * A commit action waiting for the shopper (design §5 confirm_action). Every
   * figure is computed by the backend; the panel shows Confirm / Cancel and
   * posts the id to /api/confirm. Nothing happens until it does.
   */
  | {
      type: "confirm";
      id: string;
      title: string;
      lines: { name: string; quantity: number; total?: string }[];
      details: { label: string; value: string }[];
      totals: { label: string; value: string }[];
      confirmLabel: string;
      notice?: string;
      expiresAt: string;
    }
  /** A placed order, or one looked up from the order history. */
  | {
      type: "order";
      title: string;
      code: string;
      status?: string;
      placed?: string;
      lines: { product: ProductCard; quantity: number; total?: string }[];
      details: { label: string; value: string }[];
      total?: string;
    }
  | { type: "orders"; title: string; orders: { code: string; placed?: string; status?: string; total?: string }[] }
  /** Return requests (one just created, or the shopper's list). */
  | {
      type: "returns";
      title: string;
      returns: { rma: string; order?: string; status?: string; created?: string; lines: { name: string; quantity: number; refund?: string }[]; total?: string }[];
    }
  /** A B2B quote with its items, totals and the buyer/seller comments. */
  | {
      type: "quote";
      title: string;
      code: string;
      status?: string;
      lines: { name: string; quantity: number; total?: string }[];
      total?: string;
      previousTotal?: string;
      expires?: string;
      comments: { fromSeller: boolean; author?: string; text: string }[];
    }
  /** B2B: one order waiting for an approver, with why it needs approval. */
  | {
      type: "approval";
      title: string;
      code: string;
      order: string;
      buyer?: string;
      status?: string;
      reasons: string[];
      lines: { name: string; quantity: number; total?: string }[];
      details: { label: string; value: string }[];
      total?: string;
    }
  /** B2B: orders waiting for this approver. */
  | { type: "approvals"; title: string; items: { code: string; order: string; buyer?: string; placed?: string; total?: string }[] }
  /** B2B budgets: what's left of each cost centre's budget. */
  | { type: "budgets"; title: string; items: { costCenter: string; budget?: string; spent?: string; remaining?: string; overBy?: string; period?: string; over?: boolean; usedPercent?: number; noBudget?: boolean }[] }
  /** B2B replenishment (recurring) orders. */
  | { type: "replenishments"; title: string; items: { code: string; active: boolean; schedule?: string; next?: string; total?: string }[] }
  /** Support tickets: the list, or one ticket with its messages. */
  | { type: "tickets"; title: string; tickets: { id: string; subject: string; status?: string; updated?: string; order?: string }[] }
  | {
      type: "ticket";
      title: string;
      id: string;
      subject: string;
      status?: string;
      category?: string;
      order?: string;
      messages: { author?: string; at?: string; text: string; fromStore: boolean }[];
    };

export interface ToolResult {
  /** Compact JSON for the model. */
  forModel: unknown;
  ui?: UiBlock;
  /** Every price the model saw this call, for the answer guard. */
  prices: number[];
  /** Set by tools that changed the cart, so the storefront can reload it (mini-cart sync). */
  cartChanged?: CartRef & { totalUnits: number };
  /** Commit-tier tools only: what the shopper must confirm before commit() runs. */
  proposal?: Proposal;
  /** Commit results only: the fixed reply for the shopper and the note for the model's next turn. */
  receipt?: Receipt;
}

/** What /api/confirm says after a commit; written by the tool from the store's figures, never by the model. */
export interface Receipt {
  /** Shown to the shopper when the action ran. */
  text: string;
  /** Shown if the same confirmation is sent again (nothing new happens). */
  repeatText: string;
  /** Told to the model at the start of the next turn. */
  note: string;
}

/**
 * A commit action a commit-tier tool proposes. The registry turns it into a
 * confirmation card; `payload` goes back to the tool's commit() only after the
 * shopper confirms, and only if recheck() still returns the same fingerprint.
 */
export interface Proposal {
  card: Omit<Extract<UiBlock, { type: "confirm" }>, "type" | "id" | "expiresAt">;
  payload: Record<string, string>;
  /** State the shopper agreed to (items, total, address, delivery, payment). */
  fingerprint: string;
  /** For the audit: the cart or order the action works on. */
  targetCode?: string;
  /** Reply and model note when the shopper presses Cancel. */
  onCancel: { text: string; note: string };
}

/**
 * An OCC cart the agent works on: an anonymous cart addressed by guid, or a
 * signed-in shopper's cart under users/current addressed by cart code (OCC
 * resolves "current" from the shopper's token, so it's always their own cart).
 */
export interface CartRef {
  userId: "anonymous" | "current";
  cartId: string;
}

/** Per-session cart state shared by the cart tools. */
export interface CartState {
  ref?: CartRef;
  /** In-flight cart creation, so two tool calls never create two carts. */
  creating?: Promise<CartRef>;
}

/** One write-tier tool call, for the audit log (design §5/§6 AgentActionAudit). */
export interface AuditEntry {
  at: string;
  sessionId?: string;
  /** Signed-in shopper's OCC uid, when known. */
  customerUid?: string;
  tool: string;
  tier: RiskTier;
  input: unknown;
  cartId?: string;
  outcome: "ok" | "error";
  detail?: string;
  /** Commit tier: the shopper pressed Confirm on the backend-computed card. */
  confirmedByUser?: boolean;
  /** Commit tier: the confirmation id; a repeated confirm returns the first result. */
  idempotencyKey?: string;
}

export interface ToolContext {
  occ: OccClient;
  req: OccRequestContext;
  /** Present when cart tools are in use (agent turns); absent in read-only callers. */
  cart?: CartState;
  sessionId?: string;
  /** Signed-in shopper's OCC uid (for the audit), when known. */
  customerUid?: string;
  limits?: CartLimits;
  /** Where commit-tier proposals wait for the shopper (the session's store). */
  confirmations?: ConfirmationStore;
  /** Back-in-stock alert set or removed through the assistant, for the proactive inbox (Phase 5b). */
  onWatch?: (productCode: string, on: boolean) => void;
  /** The site's channel; B2B sites need some b2bocc endpoints (e.g. adding cart entries). Defaults to b2c. */
  siteChannel?: "b2c" | "b2b";
  /** The conversation so far, oldest first (for a hand-off to customer service). */
  transcript?: readonly { from: "shopper" | "assistant"; text: string }[];
}

export interface CartLimits {
  /** Max units of one product per cart line. */
  maxQtyPerLine: number;
  /** Max cart total (site currency) the agent may build without a confirmation step. */
  maxCartValue: number;
}

/**
 * Risk tier from the design doc. Commit-tier tools (money, legal or external
 * effect) never act when the model calls them: run() only proposes, and
 * commit() runs after the shopper confirms on the card (the confirmation gate).
 */
export type RiskTier = "read" | "write" | "commit";

export interface AgentTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  tier: RiskTier;
  schema: S;
  /** Read and write tiers: does the work. Commit tier: returns a `proposal` and changes nothing. */
  run(input: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
  /** Commit tier: the current fingerprint of what was proposed, to refuse a commit if anything changed. */
  recheck?(payload: Record<string, string>, ctx: ToolContext): Promise<string>;
  /** Commit tier: does the work, once, after the shopper confirmed. */
  commit?(payload: Record<string, string>, ctx: ToolContext): Promise<ToolResult>;
}

/** A proposal waiting for the shopper. Lives in the session, so it never crosses conversations or shoppers. */
export interface Confirmation {
  id: string;
  tool: string;
  payload: Record<string, string>;
  fingerprint: string;
  targetCode?: string;
  /** OCC uid the proposal was made for; a confirm must come from the same shopper. */
  principal?: string;
  createdAt: number;
  expiresAt: number;
  state: "pending" | "running" | "done" | "cancelled" | "stale" | "failed";
  /** The commit result, returned again if the same confirmation is sent twice. */
  result?: ToolResult;
  onCancel: { text: string; note: string };
  /** The card the shopper confirms (shown again on the storefront confirm page for MCP proposals). */
  card?: Extract<UiBlock, { type: "confirm" }>;
}

export type ConfirmationStore = Map<string, Confirmation>;

export function defineTool<S extends z.ZodType>(tool: AgentTool<S>): AgentTool<S> {
  return tool;
}
