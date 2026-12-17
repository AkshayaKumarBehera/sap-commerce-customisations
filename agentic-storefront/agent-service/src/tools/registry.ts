import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { LlmToolCall, LlmToolResult } from "../llm/types.ts";
import { OccError, OccUnavailableError } from "../occ/client.ts";
import { CartRuleError } from "./cart.ts";
import type { AgentTool, AuditEntry, Confirmation, ToolContext, ToolResult } from "./types.ts";

/** How long a confirmation card stays valid. */
export const CONFIRMATION_TTL_MS = 10 * 60_000;

/** Outcome of POST /api/confirm. */
export type ConfirmOutcome =
  | { status: "done"; output: ToolResult; repeated: boolean }
  | { status: "cancelled"; text: string; note: string }
  | { status: "refused"; reason: string };

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown> & { type: "object" };
  eager_input_streaming: boolean;
}

export interface ToolExecution {
  result: LlmToolResult;
  output?: ToolResult;
}

export class ToolRegistry {
  private readonly byName: Map<string, AgentTool>;
  readonly definitions: ToolDefinition[];

  constructor(
    tools: AgentTool[],
    /** Receives one entry per write-tier call (the audit trail). */
    private readonly audit?: (entry: AuditEntry) => void,
  ) {
    // A commit-tier tool must go through the confirmation gate: it proposes in
    // run() and acts only in commit(), after the shopper confirms.
    for (const t of tools) {
      if (t.tier === "commit" && !(t.commit && t.recheck)) {
        throw new Error(`Tool ${t.name} has tier commit but no commit()/recheck(); commit tools must go through the confirmation gate`);
      }
    }
    this.byName = new Map(tools.map((t) => [t.name, t]));
    this.definitions = tools.map((t) => {
      const { $schema: _ignored, ...schema } = z.toJSONSchema(t.schema) as Record<string, unknown>;
      return {
        name: t.name,
        description: t.description,
        input_schema: schema as ToolDefinition["input_schema"],
        // Inputs stream as generated; we validate every input with zod below.
        eager_input_streaming: true,
      };
    });
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  tierOf(name: string): AgentTool["tier"] | undefined {
    return this.byName.get(name)?.tier;
  }

  async execute(block: LlmToolCall, ctx: ToolContext): Promise<ToolExecution> {
    const exec = await this.run(block, ctx);
    const tier = this.tierOf(block.name);
    if (tier === "commit") return this.toConfirmation(block, exec, ctx);
    if (tier && tier !== "read" && this.audit) {
      const ok = !exec.result.is_error;
      this.audit({
        at: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.customerUid ? { customerUid: ctx.customerUid } : {}),
        tool: block.name,
        tier,
        input: block.input,
        cartId: exec.output?.cartChanged?.cartId ?? ctx.cart?.ref?.cartId,
        outcome: ok ? "ok" : "error",
        ...(ok ? {} : { detail: String(exec.result.content).slice(0, 300) }),
      });
    }
    return exec;
  }

  /**
   * A commit-tier call: store the proposal in the session and show the card.
   * Nothing is committed here; the model is told the shopper has to confirm.
   */
  private toConfirmation(block: LlmToolCall, exec: ToolExecution, ctx: ToolContext): ToolExecution {
    const proposal = exec.output?.proposal;
    if (exec.result.is_error || !proposal) return exec;
    if (!ctx.confirmations) {
      return { result: { tool_use_id: block.id, is_error: true, content: `${block.name} needs a confirmation step, which isn't available here.` } };
    }
    // One open proposal per tool: a newer one replaces the card the shopper hasn't answered.
    for (const c of ctx.confirmations.values()) if (c.tool === block.name && c.state === "pending") c.state = "stale";
    const now = Date.now();
    const confirmation: Confirmation = {
      id: randomUUID(),
      tool: block.name,
      payload: proposal.payload,
      fingerprint: proposal.fingerprint,
      ...(proposal.targetCode ? { targetCode: proposal.targetCode } : {}),
      ...(ctx.customerUid ? { principal: ctx.customerUid } : {}),
      createdAt: now,
      expiresAt: now + CONFIRMATION_TTL_MS,
      state: "pending",
      onCancel: proposal.onCancel,
    };
    confirmation.card = { type: "confirm", id: confirmation.id, expiresAt: new Date(confirmation.expiresAt).toISOString(), ...proposal.card };
    ctx.confirmations.set(confirmation.id, confirmation);
    const forModel = {
      awaiting_confirmation: true,
      shown_to_shopper: proposal.card.title,
      note:
        "Nothing has happened yet. The shopper now sees a confirmation card with these details and Confirm / Cancel buttons. " +
        "Tell them in one line to review it and press Confirm. Don't say it's done, and don't call this tool again unless they ask for a change.",
      ...(exec.output?.forModel && typeof exec.output.forModel === "object" ? { details: exec.output.forModel } : {}),
    };
    return {
      result: { tool_use_id: block.id, content: JSON.stringify(forModel) },
      output: {
        forModel,
        prices: exec.output?.prices ?? [],
        ui: confirmation.card,
      },
    };
  }

  /**
   * The shopper answered a confirmation card. Runs the commit at most once:
   * a repeated confirm returns the first result. Refuses if the card expired,
   * belongs to another shopper, or what it showed has changed since.
   */
  async confirm(id: string, decision: "confirm" | "cancel", ctx: ToolContext): Promise<ConfirmOutcome> {
    const c = ctx.confirmations?.get(id);
    if (!c) return { status: "refused", reason: "This confirmation isn't valid any more. Ask the assistant again." };
    if (c.principal && c.principal !== ctx.customerUid) return { status: "refused", reason: "This confirmation belongs to a different account." };
    if (c.state === "done" && c.result) return { status: "done", output: c.result, repeated: true };
    if (c.state === "running") return { status: "refused", reason: "This is already being processed." };
    if (c.state === "cancelled") return { status: "cancelled", ...c.onCancel };
    if (c.state !== "pending") return { status: "refused", reason: "This confirmation was replaced or can't be used any more. Ask the assistant again." };
    if (decision === "cancel") {
      c.state = "cancelled";
      return { status: "cancelled", ...c.onCancel };
    }
    if (Date.now() > c.expiresAt) {
      c.state = "stale";
      return { status: "refused", reason: "This confirmation expired. Ask the assistant again to get an up-to-date one." };
    }
    const tool = this.byName.get(c.tool);
    if (!tool?.commit || !tool.recheck) return { status: "refused", reason: "This action isn't available any more." };

    c.state = "running";
    const audit = (outcome: "ok" | "error", detail?: string, targetCode?: string) =>
      this.audit?.({
        at: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.customerUid ? { customerUid: ctx.customerUid } : {}),
        tool: c.tool,
        tier: "commit",
        input: c.payload,
        cartId: targetCode ?? c.targetCode,
        outcome,
        ...(detail ? { detail: detail.slice(0, 300) } : {}),
        confirmedByUser: true,
        idempotencyKey: c.id,
      });
    try {
      if ((await tool.recheck(c.payload, ctx)) !== c.fingerprint) {
        c.state = "stale";
        audit("error", "changed since the confirmation was shown");
        return { status: "refused", reason: "Something changed since this was shown, so nothing was done. Ask the assistant again for an up-to-date confirmation." };
      }
      const output = await tool.commit(c.payload, ctx);
      if (!output.receipt) throw new Error(`${c.tool}.commit() returned no receipt`);
      c.state = "done";
      c.result = output;
      audit("ok", undefined, output.cartChanged?.cartId);
      return { status: "done", output, repeated: false };
    } catch (err) {
      // Not retried with the same card: if the backend's answer was lost, a
      // retry could act twice. The shopper asks again and checks their orders.
      c.state = "failed";
      const reason = err instanceof CartRuleError ? err.message : err instanceof OccError ? `the store returned ${err.status}` : "an unexpected error";
      audit("error", reason);
      console.error(`[confirm] ${c.tool} failed`, err);
      return { status: "refused", reason: `It couldn't be completed (${reason}). Check your orders and returns before trying again.` };
    }
  }

  private async run(block: LlmToolCall, ctx: ToolContext): Promise<ToolExecution> {
    const error = (content: string): ToolExecution => ({
      result: { tool_use_id: block.id, is_error: true, content },
    });

    const tool = this.byName.get(block.name);
    if (!tool) return error(`Unknown tool ${block.name}`);

    // Eager input streaming skips server-side validation and the SDK's
    // tolerant parser can return a truncated object, so validate here.
    const parsed = tool.schema.safeParse(block.input);
    if (!parsed.success) {
      return error(`Invalid input for ${block.name}: ${z.prettifyError(parsed.error)}`);
    }

    try {
      const output = await tool.run(parsed.data, ctx);
      return {
        result: { tool_use_id: block.id, content: JSON.stringify(output.forModel) },
        output,
      };
    } catch (err) {
      if (err instanceof CartRuleError) {
        return { result: { tool_use_id: block.id, is_error: true, content: err.message }, output: { forModel: err.message, prices: err.amounts } };
      }
      if (err instanceof OccError) {
        // OCC reports unknown product codes as 400 UnknownIdentifierError, not 404.
        const notFound = err.status === 404 || err.body.includes("UnknownIdentifierError");
        const hint = notFound ? "not found. This may be a model name rather than a code: try search_products with it" : `commerce backend returned ${err.status}`;
        return error(`${block.name} failed: ${hint}`);
      }
      if (err instanceof OccUnavailableError) {
        console.warn(`[tools] ${block.name}: ${err.message}`);
        const fallback =
          this.byName.has("semantic_search") && block.name !== "semantic_search"
            ? " semantic_search still works from the saved product index (last known prices, no stock): use it to describe matching products."
            : "";
        return error(
          `${block.name} failed: the store's live catalog can't be reached right now.${fallback} Don't state current prices, stock or store availability, and don't answer from memory; tell the shopper to try again shortly for those.`,
        );
      }
      if (err instanceof Error && err.name === "TimeoutError") return error(`${block.name} timed out`);
      throw err;
    }
  }
}
