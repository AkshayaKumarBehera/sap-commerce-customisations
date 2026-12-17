// Live Phase 2a check through the running agent service (model + tools + real OCC), as the test
// shopper in eval/test-shopper.local.json (run eval/setup-test-shopper-checkout.ts first). Places a
// real order on the local Commerce server with the mock payment provider.
//   npx tsx eval/live-checkout.ts            # propose, then Cancel
//   npx tsx eval/live-checkout.ts confirm    # propose, then Confirm (places the order)
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const shopper = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8787";
const decision = process.argv[2] === "confirm" ? "confirm" : "cancel";
const token = ((await (await fetch("https://localhost:9002/authorizationserver/oauth/token", {
  method: "POST",
  body: new URLSearchParams({ grant_type: "password", client_id: shopper.clientId, client_secret: shopper.clientSecret, username: shopper.uid, password: shopper.password }),
})).json()) as { access_token: string }).access_token;

let sessionId: string | undefined;
async function post(path: string, body: Record<string, unknown>, label: string) {
  const res = await fetch(`${AGENT}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ sessionId, ...body }) });
  if (!res.ok) throw new Error(`${path} ${res.status}: ${await res.text()}`);
  const events = (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
  let text = "";
  const notes: string[] = [];
  let card: { id: string; totals: { label: string; value: string }[]; details: { label: string; value: string }[] } | undefined;
  for (const e of events) {
    if (e.type === "session") sessionId = e.sessionId;
    if (e.type === "text") text += e.delta;
    if (e.type === "tool" && e.status !== "start") notes.push(`${e.name}${e.status === "error" ? "(error)" : ""}`);
    if (e.type === "ui") {
      notes.push(`ui:${e.block.type}${e.block.code ? ` ${e.block.code}` : ""}`);
      if (e.block.type === "confirm") card = e.block;
    }
    if (e.type === "cart_changed") notes.push(`cart_changed[units=${e.totalUnits}]`);
    if (e.type === "notice") notes.push(`notice: ${e.text}`);
  }
  console.log(`\n> ${label}\n  ${notes.join(", ")}\n  agent: ${text.trim().replace(/\n+/g, " ")}`);
  if (card) console.log(`  card: ${card.details.map((d) => `${d.label}: ${d.value}`).join(" | ")} | ${card.totals.map((t) => `${t.label} ${t.value}`).join(", ")}`);
  return card;
}

const card = await post("/api/chat", { message: "Add one Flexi-Tripod to my cart and check out with my saved address and card." }, "SIGNED IN: add a tripod and check out");
if (!card) throw new Error("no confirmation card");
await post("/api/confirm", { confirmationId: card.id, decision }, `pressed ${decision}`);
await post("/api/chat", { message: decision === "confirm" ? "What's the status of my latest order?" : "Did you place the order?" }, "follow-up");
