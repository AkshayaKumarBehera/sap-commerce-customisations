// Live Phase 3c check through the running B2B agent service (powertools-spa, port 8788) with the two
// users in eval/b2b-users.local.json: the buyer places an order over their limit (it waits for
// approval), the approver reviews it and decides, and the buyer sees the result. Places and decides
// real orders on the local Commerce server.
//   npx tsx eval/live-b2b-3c.ts [orderToReject]
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const users = JSON.parse(readFileSync(new URL("./b2b-users.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8788";
const rejectOrder = process.argv[2] ?? "00008039";

async function signIn(who: "buyer" | "approver"): Promise<string> {
  const res = await fetch("https://localhost:9002/authorizationserver/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: users.clientId, client_secret: users.clientSecret, username: users[who].uid, password: users[who].password }),
  });
  return ((await res.json()) as { access_token: string }).access_token;
}

type Card = { id: string; title: string; totals: { label: string; value: string }[]; details: { label: string; value: string }[] };
function chat(name: string, token: string) {
  let sessionId: string | undefined;
  return async (path: string, body: Record<string, unknown>, label: string): Promise<{ card?: Card; text: string; order?: string }> => {
    const res = await fetch(`${AGENT}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ sessionId, ...body }) });
    if (!res.ok) throw new Error(`${path} ${res.status}: ${await res.text()}`);
    const events = (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
    let text = "";
    const notes: string[] = [];
    let card: Card | undefined;
    let order: string | undefined;
    for (const e of events) {
      if (e.type === "session") sessionId = e.sessionId;
      if (e.type === "text") text += e.delta;
      if (e.type === "tool" && e.status !== "start") notes.push(`${e.name}${e.status === "error" ? "(error)" : ""}`);
      if (e.type === "ui") {
        notes.push(`ui:${e.block.type}${e.block.code ? ` ${e.block.code}` : ""}`);
        if (e.block.type === "confirm") card = e.block;
        if (e.block.type === "order") order = e.block.code;
      }
      if (e.type === "notice") notes.push(`notice: ${e.text}`);
    }
    console.log(`\n[${name}] > ${label}\n  ${notes.join(", ")}\n  agent: ${text.trim().replace(/\n+/g, " ")}`);
    if (card) console.log(`  card: ${card.title} | ${card.details.map((d) => `${d.label}: ${d.value}`).join(" | ")} | ${card.totals.map((t) => `${t.label} ${t.value}`).join(", ")}`);
    return { card, text, order };
  };
}

const buyer = chat("buyer", await signIn("buyer"));
const approver = chat("approver", await signIn("approver"));
const press = async (who: typeof buyer, card: Card | undefined, decision: "confirm" | "cancel", label: string) => {
  if (!card) return (console.log(`\n(no card for ${label})`), undefined);
  return who("/api/confirm", { confirmationId: card.id, decision }, `pressed ${decision}: ${label}`);
};

// 1. Buyer: an order over their $5,000 limit.
const placed = await press(buyer, (await buyer("/api/chat", { message: "Add 7 DH40MR to my cart and check out on our account with PO number PO-APPROVAL-2." }, "order over the limit")).card, "confirm", "place order");
const newOrder = placed?.order;

// 2. Approver: review and decide.
await approver("/api/chat", { message: "Which orders are waiting for my approval?" }, "list approvals");
await approver("/api/chat", { message: `Tell me about order ${rejectOrder}.` }, `details of ${rejectOrder}`);
await approver("/api/chat", { message: `Reject order ${rejectOrder}.` }, "reject without a reason");
await press(approver, (await approver("/api/chat", { message: "The reason: it's over this month's budget, please split it into two orders." }, "reject with a reason")).card, "confirm", `reject ${rejectOrder}`);
if (newOrder) await press(approver, (await approver("/api/chat", { message: `Approve order ${newOrder}.` }, `approve ${newOrder}`)).card, "confirm", `approve ${newOrder}`);

// 3. Buyer: sees the outcome.
await buyer("/api/chat", { message: `What's the status of orders ${rejectOrder}${newOrder ? ` and ${newOrder}` : ""}?` }, "buyer checks status");
