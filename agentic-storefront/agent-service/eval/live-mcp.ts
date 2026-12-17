// Live Phase 4a check: a scripted MCP client signs in through the agent service's OAuth front and
// the real Commerce login (as the B2C test shopper in eval/test-shopper.local.json; what a user's
// browser would do), then calls the store's tools over MCP. Never prints credentials or tokens.
// With "purchase", it also checks out over MCP: place_order returns a confirm link, and the script
// does what the storefront confirm page does (as the same shopper, signed in at the store): views
// the card and presses Confirm. That places a real order on the local Commerce server.
// With "revoke", the shopper then withdraws this assistant on "Connected assistants" (the same API
// the My Account page uses) and the script checks the assistant is stopped.
//   npx tsx eval/live-mcp.ts [agentBaseUrl] [purchase] [revoke]   # default http://localhost:8787
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const shopper = JSON.parse(readFileSync(new URL("./test-shopper.local.json", import.meta.url), "utf8")) as { uid: string; password: string; clientId: string; clientSecret: string };
const BASE = process.argv[2]?.startsWith("http") ? process.argv[2] : "http://localhost:8787";
const PURCHASE = process.argv.includes("purchase");
const REVOKE = process.argv.includes("revoke");
/** The shopper's own storefront token (what the confirm and My Account pages use). */
async function shopperStoreToken(): Promise<string> {
  const res = await fetch("https://localhost:9002/authorizationserver/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: shopper.clientId, client_secret: shopper.clientSecret, username: shopper.uid, password: shopper.password }),
  });
  return ((await res.json()) as { access_token: string }).access_token;
}
const REDIRECT = "http://localhost:6274/oauth/callback"; // never opened: we read the code from the redirect
const b64url = (b: Buffer) => b.toString("base64url");
const step = (s: string) => console.log(`- ${s}`);

/** Cookie jar for the Commerce login (the session cookie carries the sign-in between requests). */
const jar = new Map<string, string>();
async function browse(url: string, init: RequestInit = {}): Promise<Response> {
  const host = new URL(url).host;
  const cookie = [...jar.entries()].filter(([k]) => k.startsWith(`${host}|`)).map(([k, v]) => `${k.split("|")[1]}=${v}`).join("; ");
  const res = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) } });
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const [k, v] = pair!.split("=");
    jar.set(`${host}|${k!.trim()}`, v ?? "");
  }
  return res;
}
const next = (res: Response, from: string) => new URL(res.headers.get("location")!, from).toString();

// 1. Register and start the sign-in with PKCE.
const reg = (await (await fetch(`${BASE}/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Live check script", redirect_uris: [REDIRECT] }) })).json()) as { client_id: string };
step(`registered client ${reg.client_id}`);
const verifier = b64url(randomBytes(32));
const auth = new URL(`${BASE}/mcp/oauth/authorize`);
for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, state: "live", code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256" })) {
  auth.searchParams.set(k, v);
}
// Our consent page comes first (it names the app and where it sends the user back); approve it like the user would.
const consentPage = await browse(auth.toString());
if (consentPage.status !== 200) throw new Error(`expected the consent page, got ${consentPage.status}`);
const consentHtml = await consentPage.text();
const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(consentHtml)?.[1] ?? "";
step(`consent page: ${/<span class="app">([^<]*)<\/span>/.exec(consentHtml)?.[1] ?? "?"} -> ${/<span class="where">([^<]*)<\/span>/.exec(consentHtml)?.[1] ?? "?"}; approving`);
const approved = await browse(`${BASE}/mcp/oauth/consent`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: field("request"), csrf: field("csrf"), decision: "approve" }) });
if (approved.status !== 303) throw new Error(`consent wasn't accepted: ${approved.status} ${await approved.text()}`);
let url = next(approved, `${BASE}/mcp/oauth/consent`);
step(`sent to the Commerce login: ${new URL(url).origin}${new URL(url).pathname} (client ${new URL(url).searchParams.get("client_id")})`);

// 2. Walk the Commerce login like a browser: login page, sign in, approval (if shown), back to the callback.
let code: string | undefined;
for (let hop = 0; hop < 12 && !code; hop++) {
  const res = await browse(url);
  if (res.status >= 300 && res.status < 400) {
    url = next(res, url);
    if (url.startsWith(REDIRECT)) {
      const back = new URL(url);
      if (back.searchParams.get("error")) throw new Error(`sign-in refused: ${back.searchParams.get("error")} ${back.searchParams.get("error_description") ?? ""}`);
      code = back.searchParams.get("code") ?? undefined;
    }
    continue;
  }
  const html = await res.text();
  if (/name="password"/.test(html)) {
    step("Commerce login page: signing in as the test shopper");
    const action = new URL(/action="([^"]+)"/.exec(html)![1]!, url).toString();
    const r = await browse(action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: shopper.uid, password: shopper.password }).toString() });
    if (r.status < 300 || r.status >= 400) throw new Error(`login failed (${r.status})`);
    url = next(r, action);
    if (/login_error|error/.test(url)) throw new Error("Commerce rejected the login");
  } else if (/user_oauth_approval/.test(html)) {
    step("Commerce approval page: approving access for agent_mcp");
    const action = new URL(/action="([^"]+)"/.exec(html)![1]!, url).toString();
    const fields: Record<string, string> = { user_oauth_approval: "true" };
    for (const m of html.matchAll(/name="(scope\.[\w.]+)"/g)) fields[m[1]!] = "true";
    const r = await browse(action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
    url = next(r, action);
  } else {
    const forms = [...html.matchAll(/<form[^>]*>|<input[^>]*>|<button[^>]*>/gi)].map((m) => m[0].replace(/value="[^"]{24,}"/g, 'value="…"'));
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
    throw new Error(`unexpected page (${res.status}) at ${new URL(url).pathname}:\n  ${forms.join("\n  ")}\n  text: ${text}`);
  }
}
if (!code) throw new Error("no code came back");
step("redirected back to the assistant with a code");

// 3. Token exchange with the PKCE verifier.
const tokRes = await fetch(`${BASE}/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: verifier }) });
const tok = (await tokRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
if (!tok.access_token) throw new Error(`token exchange failed: ${tok.error}`);
step(`token issued (expires in ${tok.expires_in}s, refresh token: ${tok.refresh_token ? "yes" : "no"})`);
// For restart checks: keep the access token in a private file (never printed).
if (process.env.LIVE_MCP_TOKEN_OUT) (await import("node:fs")).writeFileSync(process.env.LIVE_MCP_TOKEN_OUT, tok.access_token, { mode: 0o600 });

// 4. MCP calls as the signed-in shopper.
const client = new Client({ name: "live-check", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok.access_token}` } } }));
const tools = (await client.listTools()).tools.map((t) => t.name);
step(`${tools.length} tools listed (place_order listed: ${tools.includes("place_order")})`);
const show = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = r.content[0]?.text ?? "";
  console.log(`\n> ${name} ${JSON.stringify(args)}${r.isError ? " (error)" : ""}\n  ${text.replace(/\s+/g, " ").slice(0, 400)}`);
  return r;
};
await show("search_products", { text: "tripod" });
await show("add_to_cart", { code: "3429337", quantity: 1 });
await show("view_cart", {});
await show("list_orders", { limit: 2 });
if (PURCHASE) {
  console.log("\n== purchase over MCP, confirmed on the store's page ==");
  await show("set_checkout_details", {});
  const proposal = JSON.parse((await show("place_order", {})).content[0]!.text) as { confirmation_id: string; confirm_url: string };
  step(`confirm link for the user: ${proposal.confirm_url}`);
  const status = async () => JSON.parse(((await client.callTool({ name: "get_confirmation_status", arguments: { id: proposal.confirmation_id } })) as { content: { text: string }[] }).content[0]!.text);
  step(`status before the user acts: ${(await status()).status}`);

  // The confirm page, as the shopper signed in at the storefront (their own OCC token).
  const shopperToken = await shopperStoreToken();
  const api = `${BASE}/api/confirmations/${proposal.confirmation_id}`;
  const view = (await (await fetch(api, { headers: { authorization: `Bearer ${shopperToken}` } })).json()) as { card: { title: string; details: { label: string; value: string }[]; totals: { label: string; value: string }[] }; state: string };
  step(`confirm page shows: ${view.card.title} | ${view.card.details.map((d) => `${d.label}: ${d.value}`).join(" | ")} | ${view.card.totals.map((t) => `${t.label} ${t.value}`).join(", ")} (${view.state})`);
  const done = (await (await fetch(`${api}/decision`, { method: "POST", headers: { authorization: `Bearer ${shopperToken}`, "content-type": "application/json" }, body: JSON.stringify({ decision: "confirm" }) })).json()) as { status: string; text: string };
  step(`user pressed Confirm: ${done.status}: ${done.text}`);
  const after = await status();
  step(`status the assistant sees: ${after.status}: ${after.result ?? ""}`);
}
await client.close();
if (REVOKE) {
  console.log("\n== Connected assistants: the shopper revokes this assistant ==");
  const store = await shopperStoreToken();
  const list = (await (await fetch(`${BASE}/api/mcp/grants`, { headers: { authorization: `Bearer ${store}` } })).json()) as { assistants: { id: string; name: string; connected: string; lastUsed: string }[] };
  step(`connected assistants: ${list.assistants.map((a) => `${a.name} (connected ${a.connected.slice(11, 19)}, last used ${a.lastUsed.slice(11, 19)})`).join("; ")}`);
  const mine = list.assistants.find((a) => a.name === "Live check script");
  if (!mine) throw new Error("this assistant isn't listed");
  const r = await fetch(`${BASE}/api/mcp/grants/${mine.id}/revoke`, { method: "POST", headers: { authorization: `Bearer ${store}` } });
  step(`revoke: ${r.status} ${await r.text()}`);
  const after = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  step(`assistant's next MCP call: ${after.status} (${after.headers.get("www-authenticate") ? "asked to sign in again" : "no sign-in pointer"})`);
  const refreshed = await fetch(`${BASE}/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token!, client_id: reg.client_id }) });
  step(`assistant's refresh attempt: ${refreshed.status} ${((await refreshed.json()) as { error?: string }).error ?? ""}`);
  const left = (await (await fetch(`${BASE}/api/mcp/grants`, { headers: { authorization: `Bearer ${store}` } })).json()) as { assistants: { name: string }[] };
  step(`still connected: ${left.assistants.filter((a) => a.name === "Live check script").length} of this script's assistants`);
}
