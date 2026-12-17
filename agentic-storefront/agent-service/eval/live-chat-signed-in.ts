// End-to-end signed-in conversation through the running agent service (model + tools + real OCC),
// as the test shopper in eval/test-shopper.local.json. Run: npx tsx eval/live-chat-signed-in.ts
import { readFileSync } from "node:fs";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const shopper = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8"));
const AGENT = process.env.AGENT_URL ?? "http://localhost:8787";
const tokenRes = await fetch("https://localhost:9002/authorizationserver/oauth/token", {
  method: "POST",
  body: new URLSearchParams({ grant_type: "password", client_id: shopper.clientId, client_secret: shopper.clientSecret, username: shopper.uid, password: shopper.password }),
});
const token = ((await tokenRes.json()) as { access_token: string }).access_token;

let sessionId: string | undefined;
let cartId: string | undefined;
async function say(message: string, signedIn: boolean) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signedIn) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${AGENT}/api/chat`, { method: "POST", headers, body: JSON.stringify({ message, sessionId, ...(cartId ? { cartId } : {}) }) });
  const events = (await res.text()).split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
  let text = "";
  const tools: string[] = [];
  for (const e of events) {
    if (e.type === "session") sessionId = e.sessionId;
    if (e.type === "text") text += e.delta;
    if (e.type === "tool" && e.status !== "start") tools.push(`${e.name}${e.status === "error" ? "(error)" : ""}`);
    if (e.type === "cart_changed") {
      cartId = e.userId === "anonymous" ? e.cartId : undefined; // what the panel keeps
      tools.push(`cart_changed[${e.userId} ${e.cartId} units=${e.totalUnits}]`);
    }
    if (e.type === "notice") tools.push(`notice: ${e.text}`);
  }
  console.log(`\n${signedIn ? "SIGNED IN" : "GUEST"} > ${message}\n  tools: ${tools.join(", ")}\n  agent: ${text.trim().replace(/\n+/g, " ")}`);
}

await say("Add two Flexi-Tripods to my cart.", false);
await say("I've signed in now. What's in my cart?", true);
await say("Apply voucher NOTAREALCODE please.", true);
await say("Save my cart as Weekend kit.", true);
await say("Show my saved carts.", true);
await say("Restore the Weekend kit cart, then remove the tripods from it.", true);
