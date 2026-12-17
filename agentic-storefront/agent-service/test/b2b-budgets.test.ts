import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { budgetTools } from "../src/tools/b2b/budgets.ts";
import { createTools } from "../src/tools/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ, { siteChannel: "b2b" }));
});
after(() => occ.close());

async function ask(token: string | undefined, input: Record<string, unknown> = {}) {
  const registry = new ToolRegistry(budgetTools);
  const ctx: ToolContext = { occ: client, req: token ? { accessToken: token } : {}, cart: {} as CartState, siteChannel: "b2b", ...(token ? { customerUid: SHOPPERS[token] } : {}), confirmations: new Map() as ConfirmationStore };
  const exec = await registry.execute({ id: "1", name: "list_budgets", input }, ctx);
  return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
}

describe("B2B budgets", () => {
  it("shows what's left of each cost centre's budget, from Commerce's own figures", async () => {
    const { forModel, exec } = await ask("buyer-a");
    const retail = forModel.costCenters.find((c: { code: string }) => c.code === "Rustic_Retail");
    assert.deepEqual([retail.budget, retail.spent, retail.remaining, retail.period], ["$2,500.00", "$1,712.25", "$787.75", "2026-12-01 to 2026-12-31"]);
    assert.deepEqual(retail.budgets, [{ name: "Monthly 2.5K USD", amount: "$2,500.00" }]);
    const ui = exec.output?.ui;
    assert.ok(ui?.type === "budgets");
    assert.deepEqual(ui.items.find((i) => i.costCenter === "Retail"), { costCenter: "Retail", budget: "$2,500.00", spent: "$1,712.25", remaining: "$787.75", period: "2026-12-01 to 2026-12-31", over: false, usedPercent: 68 });
    assert.ok([2500, 1712.25, 787.75].every((v) => exec.output!.prices.includes(v)), "the reply may quote these amounts");
  });

  it("flags a cost centre that's over budget, and one without a current budget", async () => {
    const { forModel, exec } = await ask("buyer-a");
    const over = forModel.costCenters.find((c: { code: string }) => c.code === "Custom_Retail");
    assert.equal(over.overBudgetBy, "$321.50");
    assert.match(over.note, /go to the approver/);
    assert.ok(exec.output!.prices.includes(321.5), "the over-budget amount, as a positive figure");
    const ui = exec.output?.ui;
    assert.ok(ui?.type === "budgets");
    assert.deepEqual(ui.items.find((i) => i.costCenter === "Custom Retail")?.over, true);
    assert.equal(ui.items.find((i) => i.costCenter === "Custom Retail")?.overBy, "$321.50", "the card says how much over, not a negative amount left");
    assert.equal(ui.items.find((i) => i.costCenter === "Custom Retail")?.usedPercent, 100);
    assert.deepEqual(forModel.costCenters.find((c: { code: string }) => c.code === "Unbudgeted"), { costCenter: "Unbudgeted", code: "Unbudgeted", note: "No budget is set for the current period." });
  });

  it("narrows to one cost centre by name or code", async () => {
    assert.deepEqual((await ask("buyer-a", { costCenter: "retail" })).forModel.costCenters.map((c: { code: string }) => c.code), ["Rustic_Retail"]);
    assert.deepEqual((await ask("buyer-a", { costCenter: "Custom_Retail" })).forModel.costCenters.map((c: { code: string }) => c.code), ["Custom_Retail"]);
    assert.match((await ask("buyer-a", { costCenter: "Marketing" })).forModel.note, /No cost centre called "Marketing"/);
  });

  it("needs a signed-in buyer", async () => {
    const r = await ask(undefined);
    assert.equal(r.error, true);
  });

  it("is offered on B2B sites only, and list_cost_centers points to it", () => {
    const b2b = createTools(testConfig(occ, { siteChannel: "b2b" }));
    const b2c = createTools(testConfig(occ, { siteChannel: "b2c" }));
    assert.ok(b2b.some((t) => t.name === "list_budgets"));
    assert.ok(!b2c.some((t) => t.name === "list_budgets"));
    assert.match(b2b.find((t) => t.name === "list_cost_centers")!.description, /list_budgets/);
  });
});
