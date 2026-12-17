// Live Phase 3a check through the running B2B agent service (powertools-spa, port 8788) as the
// buyer in eval/b2b-users.local.json: cost centres, reorder, then checkout on account with a PO
// number. Places a real order on the local Commerce server when run with "confirm".
//   npx tsx eval/live-b2b.ts            # propose, then Cancel
//   npx tsx eval/live-b2b.ts confirm    # propose, then Confirm
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const users = JSON.parse(readFileSync(new URL("./b2b-users.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8788";
const decision = process.argv[2] === "confirm" ? "confirm" : "cancel";
const reorderFrom = process.argv[3] ?? "00008001";
const token = ((await (await fetch("https://localhost:9002/authorizationserver/oauth/token", {
  method: "POST",
  body: new URLSearchParams({ grant_type: "password", client_id: users.clientId, client_secret: users.clientSecret, username: users.buyer.uid, password: users.buyer.password }),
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

await post("/api/chat", { message: "Which cost centres can I charge, and what are their budgets?" }, "cost centres");
await post("/api/chat", { message: `Reorder order ${reorderFrom} for me.` }, `reorder ${reorderFrom}`);
const card = await post("/api/chat", { message: "Check out on our account with PO number PO-LIVE-3A." }, "checkout on account");
if (!card) throw new Error("no confirmation card");
await post("/api/confirm", { confirmationId: card.id, decision }, `pressed ${decision}`);
