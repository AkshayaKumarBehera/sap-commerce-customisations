// Live Phase 2b check through the running agent service (model + tools + real OCC), as the test
// shopper in eval/test-shopper.local.json. Cancels a real test order on the local Commerce server.
//   npx tsx eval/live-care.ts [orderToCancel] [orderToKeep]
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const shopper = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8787";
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

const [cancelCode, keepCode] = [process.argv[2] ?? "00007010", process.argv[3] ?? "00007011"];
const card = await post("/api/chat", { message: `Please cancel my order ${cancelCode}.` }, `cancel order ${cancelCode}`);
if (card) await post("/api/confirm", { confirmationId: card.id, decision: "confirm" }, "pressed confirm");
await post("/api/chat", { message: `Can I return the items from order ${keepCode}?` }, `return ${keepCode} (not shipped)`);
await post("/api/chat", { message: `Please open a support ticket: one of the tripods in order ${keepCode} has a loose leg clamp.` }, "open a ticket");
await post("/api/chat", { message: "Show my support tickets." }, "list tickets");
