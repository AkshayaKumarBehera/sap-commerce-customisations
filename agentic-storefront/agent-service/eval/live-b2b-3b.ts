// Live Phase 3b check through the running B2B agent service (powertools-spa, port 8788) as the buyer
// in eval/b2b-users.local.json: quotes (drafted, submit card cancelled, draft cancelled) and a weekly
// replenishment order (scheduled, then stopped). Leaves nothing active behind.
//   npx tsx eval/live-b2b-3b.ts
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const users = JSON.parse(readFileSync(new URL("./b2b-users.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8788";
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

const start = new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10);
const press = async (card: { id: string } | undefined, decision: "confirm" | "cancel", label: string) => {
  if (!card) return console.log(`\n(no card for ${label})`);
  await post("/api/confirm", { confirmationId: card.id, decision }, `pressed ${decision}: ${label}`);
};

// Quotes: draft over the minimum, show the submit card but press Cancel (submitting can't be undone), then cancel the draft.
await post("/api/chat", { message: "Add 30 DH40MR to my cart and request a quote for it. Note for the seller: we need delivery before December 20." }, "request quote");
await press(await post("/api/chat", { message: "Submit that quote." }, "submit quote"), "cancel", "submit");
await press(await post("/api/chat", { message: "Actually, cancel that quote." }, "cancel quote"), "confirm", "cancel quote");
await post("/api/chat", { message: "Show my quotes." }, "list quotes");

// Replenishment: schedule weekly, then stop it.
await post("/api/chat", { message: "Add one Hammer drill 6002 to my cart." }, "add drill");
await press(await post("/api/chat", { message: `Set this up as a recurring order every Monday starting ${start}, on our account with PO number PO-WEEKLY.` }, "schedule replenishment"), "confirm", "schedule");
await press(await post("/api/chat", { message: "Stop that replenishment order." }, "stop replenishment"), "confirm", "stop");
