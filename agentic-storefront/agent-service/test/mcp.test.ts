import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { cartTools } from "../src/tools/cart.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import { orderTools } from "../src/tools/orders.ts";
import { b2cCheckoutTools } from "../src/tools/b2c/checkout.ts";
import type { AuditEntry } from "../src/tools/types.ts";
import { startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

const REDIRECT = "http://localhost:6274/oauth/callback";
const b64url = (b: Buffer) => b.toString("base64url");

async function startMcpApp(audit?: (e: AuditEntry) => void, extra: Partial<import("../src/config.ts").Config> = {}) {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const app = await startApp(
    occ,
    () => ({ text: "unused" }),
    { mcpClient: { id: "agent_mcp", secret: "mcp-secret" }, publicBaseUrl: `http://127.0.0.1:${port}`, ...extra },
    port,
    [...catalogTools, ...cartTools, ...orderTools, ...b2cCheckoutTools],
    audit,
  );
  return app;
}

/** Our consent page for an authorize request: approves (or cancels) it like the user's browser, returns the next redirect. */
async function answerConsent(base: string, authorizeRes: Response, decision: "approve" | "cancel" = "approve", opts: { withCookie?: boolean } = {}) {
  assert.equal(authorizeRes.status, 200, "authorize shows our consent page first");
  const html = await authorizeRes.text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? "";
  const cookie = (authorizeRes.headers.get("set-cookie") ?? "").split(";")[0]!;
  const res = await fetch(`${base}/mcp/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(opts.withCookie === false ? {} : { cookie }) },
    body: new URLSearchParams({ request: field("request"), csrf: field("csrf"), decision }),
  });
  return { res, html, location: res.headers.get("location") };
}

/** Registers a client and runs the PKCE sign-in through our consent page and the (mock) Commerce login; returns its tokens. */
async function signIn(base: string, opts: { as?: string; verifierOverride?: string } = {}) {
  if (opts.as) occ.login.as = opts.as;
  const reg = await (await fetch(`${base}/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test assistant", redirect_uris: [REDIRECT] }) })).json() as { client_id: string };
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const auth = new URL(`${base}/mcp/oauth/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz" })) auth.searchParams.set(k, v);
  const { res: toCommerce, location } = await answerConsent(base, await fetch(auth, { redirect: "manual" }));
  assert.equal(toCommerce.status, 303);
  const commerceLogin = new URL(location!);
  assert.equal(commerceLogin.pathname, "/authorizationserver/oauth/authorize");
  assert.equal(commerceLogin.searchParams.get("client_id"), "agent_mcp", "the user signs in at Commerce with the agent_mcp client");
  const fromCommerce = await fetch(commerceLogin, { redirect: "manual" });
  const callback = new URL(fromCommerce.headers.get("location")!);
  const toClient = await fetch(callback, { redirect: "manual" });
  const final = new URL(toClient.headers.get("location")!);
  assert.equal(final.origin + final.pathname, REDIRECT);
  assert.equal(final.searchParams.get("state"), "xyz");
  const code = final.searchParams.get("code")!;
  const tokenRes = await fetch(`${base}/mcp/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: opts.verifierOverride ?? verifier }),
  });
  return { status: tokenRes.status, body: (await tokenRes.json()) as { access_token?: string; refresh_token?: string; error?: string }, clientId: reg.client_id, code, verifier };
}

async function mcpClient(base: string, token: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

describe("MCP OAuth front", () => {
  const authorizeUrl = (base: string, clientId: string, redirect = REDIRECT) =>
    `${base}/mcp/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirect)}&state=s1&code_challenge=${b64url(createHash("sha256").update(b64url(randomBytes(32))).digest())}&code_challenge_method=S256`;

  it("shows its own consent page naming the app and where it sends the user back, before Commerce", async () => {
    const app = await startMcpApp();
    try {
      const evil = "https://attacker.example/cb";
      const reg = await (await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: '<script>alert(1)</script>Claude', redirect_uris: [evil] }) })).json() as { client_id: string };
      const page = await fetch(authorizeUrl(app.url, reg.client_id, evil), { redirect: "manual" });
      assert.equal(page.status, 200, "no redirect to Commerce before the user approves here");
      assert.equal(page.headers.get("x-frame-options"), "DENY");
      assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      assert.match(page.headers.get("set-cookie") ?? "", /HttpOnly; SameSite=Strict/);
      const html = await page.clone().text();
      assert.ok(!html.includes("<script>"), "the app's name is escaped");
      assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;Claude/);
      assert.match(html, /isn't verified/);
      assert.match(html, /https:\/\/attacker\.example\/cb/, "shows where it sends the user");
      assert.match(html, /Only continue if you started this/, "warns for non-local redirects");

      // Approval without the page's cookie (another site submitting the form) is refused.
      const forged = await answerConsent(app.url, page, "approve", { withCookie: false });
      assert.equal(forged.res.status, 403);
    } finally {
      await app.close();
    }
  });

  it("cancel goes back to the app with access_denied; the callback refuses a sign-in nobody approved", async () => {
    const app = await startMcpApp();
    try {
      const reg = await (await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json() as { client_id: string };
      const { res, location } = await answerConsent(app.url, await fetch(authorizeUrl(app.url, reg.client_id), { redirect: "manual" }), "cancel");
      assert.equal(res.status, 303);
      const back = new URL(location!);
      assert.equal(back.origin + back.pathname, REDIRECT);
      assert.equal(back.searchParams.get("error"), "access_denied");
      assert.equal(back.searchParams.get("state"), "s1");

      // Skipping our page: take the request id from it and go straight to the callback.
      const page = await fetch(authorizeUrl(app.url, reg.client_id), { redirect: "manual" });
      const request = /name="request" value="([^"]+)"/.exec(await page.text())![1]!;
      const skipped = await fetch(`${app.url}/mcp/oauth/callback?state=${request}&code=anything`, { redirect: "manual" });
      assert.equal(skipped.status, 400);
      assert.match(await skipped.text(), /wasn't approved/);
    } finally {
      await app.close();
    }
  });

  it("rate-limits the sign-in routes per address", async () => {
    const app = await startMcpApp();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 32; i++) codes.push((await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).status);
      assert.equal(codes.filter((c) => c === 201).length, 30);
      assert.equal(codes.at(-1), 429);
      const discovery = await fetch(`${app.url}/.well-known/oauth-authorization-server`);
      assert.equal(discovery.status, 200, "discovery isn't limited");
    } finally {
      await app.close();
    }
  });

  it("publishes discovery metadata and answers 401 with a pointer to it", async () => {
    const app = await startMcpApp();
    try {
      const prm = await (await fetch(`${app.url}/.well-known/oauth-protected-resource`)).json() as { resource: string; authorization_servers: string[] };
      assert.equal(prm.resource, `${app.url}/mcp`);
      const as = await (await fetch(`${app.url}/.well-known/oauth-authorization-server`)).json() as { code_challenge_methods_supported: string[]; registration_endpoint: string };
      assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
      const r = await fetch(`${app.url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 401);
      assert.equal(r.headers.get("www-authenticate"), `Bearer resource_metadata="${app.url}/.well-known/oauth-protected-resource"`);
      assert.equal(r.headers.get("access-control-allow-origin"), "*");
    } finally {
      await app.close();
    }
  });

  it("refuses bad registrations and authorize requests without PKCE", async () => {
    const app = await startMcpApp();
    try {
      const bad = await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
      assert.equal(bad.status, 400, "http redirect URIs only on localhost");
      const reg = await (await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json() as { client_id: string };
      const noPkce = await fetch(`${app.url}/mcp/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}`, { redirect: "manual" });
      assert.equal(new URL(noPkce.headers.get("location")!).searchParams.get("error"), "invalid_request");
      const wrongRedirect = await fetch(`${app.url}/mcp/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("http://localhost:1/other")}`, { redirect: "manual" });
      assert.equal(wrongRedirect.status, 400, "never redirects to an unregistered URI");
    } finally {
      await app.close();
    }
  });

  it("signs in through Commerce with PKCE; codes are single-use and need the right verifier", async () => {
    const app = await startMcpApp();
    try {
      assert.equal((await signIn(app.url, { verifierOverride: b64url(randomBytes(32)) })).body.error, "invalid_grant", "wrong verifier");
      const ok = await signIn(app.url);
      assert.equal(ok.status, 200);
      assert.ok(ok.body.access_token && ok.body.refresh_token);
      assert.notEqual(ok.body.access_token, "shopper-a", "the MCP client never gets the Commerce token");
      const reuse = await fetch(`${app.url}/mcp/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code: ok.code, client_id: ok.clientId, redirect_uri: REDIRECT, code_verifier: ok.verifier }),
      });
      assert.equal(((await reuse.json()) as { error: string }).error, "invalid_grant", "a code works once");

      occ.login.refuse = true;
      const reg = await (await fetch(`${app.url}/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json() as { client_id: string };
      const challenge = b64url(createHash("sha256").update(b64url(randomBytes(32))).digest());
      const start = await fetch(`${app.url}/mcp/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}&code_challenge_method=S256`, { redirect: "manual" });
      const { location } = await answerConsent(app.url, start);
      const back = await fetch(new URL((await fetch(new URL(location!), { redirect: "manual" })).headers.get("location")!), { redirect: "manual" });
      assert.equal(new URL(back.headers.get("location")!).searchParams.get("error"), "access_denied");
    } finally {
      occ.login.refuse = false;
      await app.close();
    }
  });
});

describe("MCP tools", () => {
  it("lists the store's tools and runs them as the signed-in user", async () => {
    const audit: AuditEntry[] = [];
    const app = await startMcpApp((e) => audit.push(e));
    try {
      const { body } = await signIn(app.url, { as: "shopper-b" });
      const client = await mcpClient(app.url, body.access_token!);
      assert.match(client.getInstructions() ?? "", /only return a confirm_url: give it to the user, who confirms on the store's own page/);
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const n of ["search_products", "add_to_cart", "view_cart", "list_orders", "set_checkout_details"]) assert.ok(names.includes(n), n);
      assert.ok(names.includes("place_order") && names.includes("get_confirmation_status"), "commit tools propose; the status tool reports the outcome");

      const search = await client.callTool({ name: "search_products", arguments: { text: "battery" } });
      assert.equal(search.isError, false);
      const added = await client.callTool({ name: "add_to_cart", arguments: { code: "1981415", quantity: 2 } });
      assert.equal(added.isError, false, JSON.stringify(added.content));
      const viewed = (await client.callTool({ name: "view_cart", arguments: {} })) as { content: { type: string; text: string }[] };
      const cart = JSON.parse(viewed.content[0]!.text);
      assert.deepEqual(cart.entries.map((e: { code: string; quantity: number }) => [e.code, e.quantity]), [["1981415", 2]]);
      const row = audit.find((a) => a.tool === "add_to_cart")!;
      assert.equal(row.customerUid, "ben@example.test", "audited as the signed-in user");
      assert.match(row.sessionId ?? "", /^mcp:/);

      const invalid = await client.callTool({ name: "add_to_cart", arguments: { code: "1981415", quantity: -3 } });
      assert.equal(invalid.isError, true, "inputs are validated like in the chat");
      const unknown = await client.callTool({ name: "no_such_tool", arguments: {} });
      assert.equal(unknown.isError, true);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it("rotates tokens on refresh and stops a revoked Commerce sign-in", async () => {
    const app = await startMcpApp();
    try {
      const first = await signIn(app.url, { as: "shopper-c" });
      const refreshed = await (await fetch(`${app.url}/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.body.refresh_token!, client_id: first.clientId }) })).json() as { access_token: string; refresh_token: string };
      assert.ok(refreshed.access_token && refreshed.access_token !== first.body.access_token);
      const old = await fetch(`${app.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${first.body.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      assert.equal(old.status, 401, "the previous access token stops working");
      const reuse = await fetch(`${app.url}/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.body.refresh_token!, client_id: first.clientId }) });
      assert.equal(reuse.status, 400, "a refresh token works once");
      const client = await mcpClient(app.url, refreshed.access_token);
      assert.ok((await client.listTools()).tools.length > 5);
      await client.close();
    } finally {
      await app.close();
    }
  });
});

describe("confirming MCP proposals on the storefront (4b)", () => {
  const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
  const placements = () => occ.requests.filter((u) => u.pathname.endsWith("/users/current/orders") && u.searchParams.has("cartId")).length;
  const page = (base: string, id: string, token?: string, decision?: "confirm" | "cancel") =>
    fetch(`${base}/api/confirmations/${id}${decision ? "/decision" : ""}`, {
      method: decision ? "POST" : "GET",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(decision ? { "content-type": "application/json" } : {}) },
      ...(decision ? { body: JSON.stringify({ decision }) } : {}),
    });

  it("returns a confirm link instead of acting; only the same account confirms, once", async () => {
    const app = await startMcpApp();
    try {
      const { body } = await signIn(app.url, { as: "shopper-d" });
      const client = await mcpClient(app.url, body.access_token!);
      await client.callTool({ name: "add_to_cart", arguments: { code: "1981415" } });
      await client.callTool({ name: "set_checkout_details", arguments: {} });
      const before = placements();
      const proposal = text(await client.callTool({ name: "place_order", arguments: {} }));
      assert.equal(proposal.awaiting_confirmation, true);
      assert.equal(proposal.confirm_url, `http://shop.test/agent/confirm/${proposal.confirmation_id}`);
      assert.equal(proposal.summary.total, "$51.98");
      assert.match(proposal.note, /Nothing has happened yet.*You can't confirm it yourself/);
      assert.equal(placements(), before, "nothing ordered by the proposal");
      const id = proposal.confirmation_id as string;
      assert.equal(text(await client.callTool({ name: "get_confirmation_status", arguments: { id } })).status, "pending");

      assert.equal((await page(app.url, id)).status, 401, "sign-in required");
      assert.equal((await page(app.url, id, "shopper-a")).status, 403, "another account can't see it");
      assert.equal((await page(app.url, id, "shopper-a", "confirm")).status, 403, "or confirm it");
      const view = (await (await page(app.url, id, "shopper-d")).json()) as { card: { title: string; totals: { value: string }[] }; state: string };
      assert.deepEqual([view.card.title, view.state, view.card.totals.at(-1)?.value], ["Place this order?", "pending", "$51.98"]);

      const done = (await (await page(app.url, id, "shopper-d", "confirm")).json()) as { status: string; text: string; ui?: { type: string; code: string } };
      assert.equal(done.status, "done");
      assert.match(done.text, /^Done: order \d+ is placed, total \$51\.98/);
      assert.equal(done.ui?.type, "order");
      assert.equal(placements() - before, 1);
      const again = (await (await page(app.url, id, "shopper-d", "confirm")).json()) as { text: string };
      assert.match(again.text, /already done/);
      assert.equal(placements() - before, 1, "one order");

      const status = text(await client.callTool({ name: "get_confirmation_status", arguments: { id } }));
      assert.equal(status.status, "confirmed");
      assert.match(status.result, /^Done: order/);
      assert.equal((await page(app.url, "00000000-0000-4000-8000-000000000000", "shopper-d")).status, 404);
      await client.close();
    } finally {
      await app.close();
    }
  });

  it("Cancel on the page does nothing and the assistant sees it", async () => {
    const app = await startMcpApp();
    try {
      const { body } = await signIn(app.url, { as: "shopper-e" });
      const client = await mcpClient(app.url, body.access_token!);
      await client.callTool({ name: "add_to_cart", arguments: { code: "1981415" } });
      await client.callTool({ name: "set_checkout_details", arguments: {} });
      const before = placements();
      const id = text(await client.callTool({ name: "place_order", arguments: {} })).confirmation_id as string;
      const cancelled = (await (await page(app.url, id, "shopper-e", "cancel")).json()) as { status: string; text: string };
      assert.deepEqual([cancelled.status, cancelled.text], ["cancelled", "Cancelled. Nothing was ordered, and your cart is unchanged."]);
      assert.equal(placements(), before);
      assert.equal(text(await client.callTool({ name: "get_confirmation_status", arguments: { id } })).status, "cancelled");
      assert.equal(text(await client.callTool({ name: "get_confirmation_status", arguments: { id: "nope" } })).status, "unknown");
      await client.close();
    } finally {
      await app.close();
    }
  });
});

describe("connected assistants and limits (4c)", () => {
  const grants = async (base: string, token: string) =>
    (await (await fetch(`${base}/api/mcp/grants`, { headers: { authorization: `Bearer ${token}` } })).json()) as { assistants: { id: string; name: string; connected: string; lastUsed: string }[] };
  const revoke = (base: string, id: string, token: string) => fetch(`${base}/api/mcp/grants/${id}/revoke`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  const toolsList = (base: string, token: string) =>
    fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });

  it("lists only the user's own assistants; withdrawing one stops it at once and revokes the store token", async () => {
    const app = await startMcpApp();
    try {
      const one = await signIn(app.url, { as: "shopper-g" });
      const two = await signIn(app.url, { as: "shopper-g" });
      assert.equal((await fetch(`${app.url}/api/mcp/grants`)).status, 401, "sign-in required");
      const mine = await grants(app.url, "shopper-g");
      assert.equal(mine.assistants.length, 2);
      assert.equal(mine.assistants[0]!.name, "Test assistant");
      assert.deepEqual((await grants(app.url, "shopper-a")).assistants, [], "others don't see them");

      // A pending confirm link of the assistant being withdrawn.
      const client = await mcpClient(app.url, one.body.access_token!);
      await client.callTool({ name: "add_to_cart", arguments: { code: "1981415" } });
      await client.callTool({ name: "set_checkout_details", arguments: {} });
      const proposal = JSON.parse(((await client.callTool({ name: "place_order", arguments: {} })) as { content: { text: string }[] }).content[0]!.text) as { confirmation_id: string };
      await client.close();

      const target = mine.assistants[0]!;
      assert.equal((await revoke(app.url, target.id, "shopper-a")).status, 404, "can't withdraw someone else's");
      const before = occ.revokedTokens.length;
      assert.equal((await revoke(app.url, target.id, "shopper-g")).status, 200);
      assert.deepEqual(occ.revokedTokens.slice(before), ["shopper-g"], "the Commerce token is revoked at the store too");
      const left = await grants(app.url, "shopper-g");
      assert.equal(left.assistants.length, 1);
      const statuses = [(await toolsList(app.url, one.body.access_token!)).status, (await toolsList(app.url, two.body.access_token!)).status].sort();
      assert.deepEqual(statuses, [200, 401], "exactly the withdrawn assistant is stopped");

      await revoke(app.url, left.assistants[0]!.id, "shopper-g");
      assert.equal((await toolsList(app.url, one.body.access_token!)).status, 401);
      assert.equal((await toolsList(app.url, two.body.access_token!)).status, 401);
      const link = await fetch(`${app.url}/api/confirmations/${proposal.confirmation_id}`, { headers: { authorization: "Bearer shopper-g" } });
      assert.equal(link.status, 404, "a withdrawn assistant's pending confirm links stop working");
      const refresh = await fetch(`${app.url}/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: one.body.refresh_token!, client_id: one.clientId }) });
      assert.equal(refresh.status, 400, "and it can't refresh its way back");
    } finally {
      await app.close();
    }
  });

  it("limits requests per sign-in", async () => {
    const app = await startMcpApp(undefined, { mcpRateLimitPerMinute: 2 });
    try {
      const { body } = await signIn(app.url, { as: "shopper-c" });
      const statuses = [];
      for (let i = 0; i < 3; i++) statuses.push((await toolsList(app.url, body.access_token!)).status);
      assert.deepEqual(statuses, [200, 200, 429]);
    } finally {
      await app.close();
    }
  });
});

describe("MCP sign-ins survive restarts (encrypted store)", () => {
  const listStatus = async (base: string, token: string) =>
    (await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;

  it("keeps sign-ins across a restart, encrypted on disk; revocations stay revoked; a wrong key starts empty", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "mcp-store-")), "signins.enc");
    const key = randomBytes(32).toString("base64");
    const store = { mcpStore: { path: file, key } };

    const a = await startMcpApp(undefined, store);
    const one = await signIn(a.url, { as: "shopper-d" });
    const two = await signIn(a.url, { as: "shopper-d" });
    await a.close();
    const raw = readFileSync(file, "utf8");
    assert.ok(!raw.includes("shopper-d") && !raw.includes(one.body.access_token!), "nothing readable on disk");
    assert.equal(statSync(file).mode & 0o777, 0o600, "owner-only file");

    const b = await startMcpApp(undefined, store);
    try {
      assert.equal(await listStatus(b.url, one.body.access_token!), 200, "still signed in after the restart");
      const assistants = (await (await fetch(`${b.url}/api/mcp/grants`, { headers: { authorization: "Bearer shopper-d" } })).json()) as { assistants: { id: string }[] };
      assert.equal(assistants.assistants.length, 2);
      // Newest first: `one` signed in first, so it's the last entry.
      await fetch(`${b.url}/api/mcp/grants/${assistants.assistants.at(-1)!.id}/revoke`, { method: "POST", headers: { authorization: "Bearer shopper-d" } });
      assert.equal(await listStatus(b.url, one.body.access_token!), 401);
      assert.equal(await listStatus(b.url, two.body.access_token!), 200);
    } finally {
      await b.close();
    }

    const c = await startMcpApp(undefined, store);
    try {
      assert.equal(await listStatus(c.url, one.body.access_token!), 401, "a revoked sign-in stays revoked after a restart");
      assert.equal(await listStatus(c.url, two.body.access_token!), 200, "the other one is still there");
    } finally {
      await c.close();
    }

    const wrong = await startMcpApp(undefined, { mcpStore: { path: file, key: randomBytes(32).toString("base64") } });
    try {
      assert.equal(await listStatus(wrong.url, two.body.access_token!), 401, "unreadable with another key: starts empty");
    } finally {
      await wrong.close();
    }
  });
});

describe("MCP client registrations", () => {
  it("at the cap, drops the oldest unused registration instead of all of them, and forgets unused ones after a week", async () => {
    const { McpOAuth } = await import("../src/mcp/oauth.ts");
    let now = Date.parse("2026-12-01T00:00:00Z");
    const oauth = new McpOAuth({ baseUrl: "http://127.0.0.1:1", commerceOrigin: "http://127.0.0.1:2", client: { id: "agent_mcp", secret: "x" }, occ: {} as never, whoIs: async () => undefined, now: () => now });
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) {
      now += 1;
      ids.push(oauth.register({ redirect_uris: [REDIRECT] }).client_id as string);
    }
    now += 1;
    const extra = oauth.register({ redirect_uris: [REDIRECT] }).client_id as string;
    const known = (id: string) => "location" in oauth.authorize(new URLSearchParams({ client_id: id, redirect_uri: REDIRECT, response_type: "nope" }));
    assert.equal(known(ids[1]!), true, "the others are kept");
    assert.equal(known(extra), true);
    assert.throws(() => oauth.authorize(new URLSearchParams({ client_id: ids[0]!, redirect_uri: REDIRECT })), /Unknown client_id/, "only the oldest was dropped");

    now += 8 * 24 * 60 * 60_000;
    oauth.register({ redirect_uris: [REDIRECT] }); // runs the sweep
    assert.throws(() => oauth.authorize(new URLSearchParams({ client_id: extra, redirect_uri: REDIRECT })), /Unknown client_id/, "unused registrations expire after a week");
  });
});
