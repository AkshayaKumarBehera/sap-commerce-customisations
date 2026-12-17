// B2B budgets: how much of each cost centre's budget is left. Standard OCC only gives buyers the
// budget limits (GET /costcenters); what's been spent is admin-only. So agenticcommerceocc's
// GET /{site}/agent/budgets computes it with Commerce's own B2B services, the way the approval
// process does: budget = the cost centre's current budgets, spent = everything booked against the
// cost centre in that period (all buyers' orders), remaining = budget - spent. An order that would
// take a cost centre past its budget goes to the approver.
import { z } from "zod";
import { requireSignedIn } from "../cart.ts";
import { defineTool, type AgentTool, type UiBlock } from "../types.ts";

interface CostCenterBudget {
  code: string;
  name?: string;
  currency?: string;
  budget?: number;
  spent?: number;
  remaining?: number;
  periodStart?: string;
  periodEnd?: string;
  budgets?: { code: string; name?: string; amount?: number; startDate?: string; endDate?: string }[];
}

function money(value: number | undefined, currency: string | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format(value);
  } catch {
    return value.toFixed(2);
  }
}

const period = (c: CostCenterBudget) => (c.periodStart && c.periodEnd ? `${c.periodStart} to ${c.periodEnd}` : undefined);

const listBudgets = defineTool({
  name: "list_budgets",
  description:
    "Signed-in B2B buyers: how much of each cost centre's budget is left: the budget for the current period, what's already been " +
    "booked against it (every buyer's orders charged to that cost centre in the period), and what remains. These are the figures the " +
    "store's approval process uses: an order that would take a cost centre over its budget goes to the approver.",
  tier: "read",
  schema: z.object({
    costCenter: z.string().trim().min(1).max(80).optional().describe("Only this cost centre (its code or name); leave out for all of them."),
  }),
  async run(input, ctx) {
    requireSignedIn(ctx, "Budgets");
    const res = await ctx.occ.get<{ costCenters?: CostCenterBudget[] }>("/agent/budgets", {}, ctx.req);
    const want = input.costCenter?.toLowerCase();
    const list = (res.costCenters ?? []).filter((c) => !want || c.code.toLowerCase() === want || c.name?.toLowerCase() === want);
    if (!list.length) {
      return {
        forModel: { costCenters: [], note: want ? `No cost centre called "${input.costCenter}" that the buyer can charge.` : "The buyer has no cost centres they can charge." },
        prices: [],
      };
    }
    const forModel = list.map((c) => {
      const has = c.budget !== undefined && c.budget !== null;
      return {
        costCenter: c.name ?? c.code,
        code: c.code,
        ...(has
          ? {
              budget: money(c.budget, c.currency),
              spent: money(c.spent, c.currency),
              remaining: money(c.remaining, c.currency),
              period: period(c),
              ...((c.remaining ?? 0) < 0 ? { overBudgetBy: money(-(c.remaining ?? 0), c.currency), note: "Over budget: new orders on it go to the approver." } : {}),
              budgets: (c.budgets ?? []).map((b) => ({ name: b.name ?? b.code, amount: money(b.amount, c.currency) })),
            }
          : { note: "No budget is set for the current period." }),
      };
    });
    const ui: UiBlock = {
      type: "budgets",
      title: want ? `Budget: ${list[0]!.name ?? list[0]!.code}` : "Budgets",
      items: list.map((c) => ({
        costCenter: c.name ?? c.code,
        ...(c.budget !== undefined && c.budget !== null
          ? { budget: money(c.budget, c.currency), spent: money(c.spent, c.currency), remaining: money(c.remaining, c.currency), ...((c.remaining ?? 0) < 0 ? { overBy: money(-(c.remaining ?? 0), c.currency) } : {}), period: period(c), over: (c.remaining ?? 0) < 0, usedPercent: c.budget > 0 ? Math.min(100, Math.max(0, Math.round(((c.spent ?? 0) / c.budget) * 100))) : 0 }
          : { noBudget: true }),
      })),
    };
    // Every amount the reply may quote (an over-budget amount is quoted as a positive figure).
    const prices = list.flatMap((c) => [c.budget, c.spent, c.remaining, c.remaining !== undefined && c.remaining < 0 ? -c.remaining : undefined, ...(c.budgets ?? []).map((b) => b.amount)]).filter((v): v is number => typeof v === "number");
    return { forModel: { costCenters: forModel }, ui, prices };
  },
});

export const budgetTools: AgentTool[] = [listBudgets];
