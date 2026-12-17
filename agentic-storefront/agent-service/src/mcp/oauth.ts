// OAuth front for MCP clients (Phase 4a, design §5 "External MCP clients"). MCP clients (Claude,
// MCP Inspector) need OAuth 2.1 with PKCE, discovery metadata and dynamic client registration; the
// Commerce authorization server (Spring Security OAuth 2.5) has none of those. So this service is
// the authorization server the MCP client sees, and Commerce stays the identity provider:
//
//   MCP client --/authorize (PKCE)--> here: our consent page (which app, where it sends you back)
//   user approves --> here --redirect--> Commerce login (agent_mcp client)
//   Commerce --code--> /callback here --code+secret--> Commerce token (kept here, never sent out)
//   here --our code--> MCP client --/token + PKCE verifier--> our access/refresh tokens
//
// The consent page is ours because Commerce can't tell apps apart: every MCP client signs in there as
// the one agent_mcp client, so its approval page can't say who is asking. Without our own page, any
// app registered here (any name, any https redirect) could send a shopper a sign-in link and receive
// their code (the "confused deputy" problem in the MCP security guidance). The approval is a form
// with a one-time token that must match a SameSite=Strict cookie set with the page, so another site
// can't submit it, and the page can't be framed.
// MCP clients only ever hold this service's opaque tokens; each maps to a grant holding the user's
// Commerce tokens, refreshed here. Revoking a grant (Phase 4c) ends that client's access.
// Registered clients and grants are kept in memory and, when a store is configured, saved encrypted
// (./store.ts) so assistants stay signed in across restarts. Pending sign-ins and codes (minutes)
// are memory only. One instance per store file.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OccClient } from "../occ/client.ts";
import type { EncryptedStore } from "./store.ts";

const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
/** Sign-ins in progress at once; beyond this, new ones are refused until some finish or expire. */
const MAX_PENDING = 1000;
/** Registered clients kept; beyond this, ones that never signed anyone in are dropped, oldest first. */
const MAX_CLIENTS = 1000;
/** A registered client that never completes a sign-in is forgotten after this long. */
const UNUSED_CLIENT_TTL_MS = 7 * 24 * 60 * 60_000;
const CONSENT_COOKIE = "mcp_consent";
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 24 * 60 * 60_000;
/** Refresh the Commerce token this long before it expires. */
const COMMERCE_SKEW_MS = 60_000;

export interface McpOAuthOptions {
  /** This service's public origin, e.g. http://localhost:8787 (the issuer and resource). */
  baseUrl: string;
  /** The Commerce origin (authorization server), e.g. https://localhost:9002 */
  commerceOrigin: string;
  /** The agent_mcp OAuth client (confidential; its secret never leaves this service). */
  client: { id: string; secret: string };
  occ: OccClient;
  /** Who a Commerce token belongs to (OCC uid), or undefined if it can't be told. */
  whoIs: (commerceToken: string) => Promise<string | undefined>;
  /** Where clients and grants survive restarts (encrypted); undefined = memory only. */
  store?: EncryptedStore;
  /** The store's name on the consent page, e.g. "electronics-spa". */
  storeName?: string;
  now?: () => number;
}

/** A registered MCP client (dynamic client registration, RFC 7591): public, PKCE only. */
interface RegisteredClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
}

/** One user's consent for one MCP client: the Commerce tokens and this service's tokens on top. */
export interface Grant {
  id: string;
  clientId: string;
  clientName: string;
  uid: string;
  createdAt: number;
  lastUsedAt: number;
  commerce: { accessToken: string; refreshToken?: string; expiresAt: number };
  /** Hashes of this service's current tokens (we never store them in clear). */
  accessHash?: string;
  accessExpiresAt: number;
  refreshHash?: string;
  refreshExpiresAt: number;
}

const b64url = (buf: Buffer) => buf.toString("base64url");
const token = () => b64url(randomBytes(32));
const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** What /authorize answers: a redirect (errors back to the client), or our consent page. */
export type AuthorizeResult = { location: string } | { consent: { request: string; csrf: string; clientName: string; redirectUri: string } };

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/** An OAuth error response (RFC 6749 §5.2). */
class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** Redirect URIs MCP clients may register: https anywhere, http only on localhost (native/dev clients). */
function allowedRedirect(uri: string): boolean {
  if (!URL.canParse(uri)) return false;
  const u = new URL(uri);
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

export class McpOAuth {
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly pending = new Map<string, { clientId: string; redirectUri: string; challenge: string; state?: string; expiresAt: number; csrf: string; consented: boolean }>();
  private readonly codes = new Map<string, { grantId: string; clientId: string; redirectUri: string; challenge: string; expiresAt: number }>();
  /** Grants by id; tokens are looked up through the hash indexes below. */
  readonly grants = new Map<string, Grant>();
  private readonly byAccess = new Map<string, string>();
  private readonly byRefresh = new Map<string, string>();
  private readonly now: () => number;

  private saveTimer?: NodeJS.Timeout;

  constructor(private readonly o: McpOAuthOptions) {
    this.now = o.now ?? Date.now;
    this.restore();
  }

  /** Loads clients and grants saved by a previous run; expired grants are dropped. */
  private restore() {
    const saved = this.o.store?.load() as { clients?: RegisteredClient[]; grants?: Grant[] } | undefined;
    if (!saved) return;
    const now = this.now();
    for (const c of saved.clients ?? []) this.clients.set(c.clientId, c);
    for (const g of saved.grants ?? []) {
      if (g.refreshExpiresAt < now) continue;
      this.grants.set(g.id, g);
      if (g.accessHash && g.accessExpiresAt > now) this.byAccess.set(g.accessHash, g.id);
      if (g.refreshHash) this.byRefresh.set(g.refreshHash, g.id);
    }
    console.log(`[mcp-oauth] restored ${this.clients.size} client(s) and ${this.grants.size} sign-in(s)`);
  }

  /** Saves clients and grants shortly after a change (coalesced); no-op without a store. */
  private persist() {
    if (!this.o.store || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref();
  }

  /** Writes now (also used on shutdown and in tests). */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.o.store) return;
    try {
      this.o.store.save({ clients: [...this.clients.values()], grants: [...this.grants.values()].filter((g) => g.refreshHash) });
    } catch (err) {
      console.error("[mcp-oauth] couldn't save sign-ins:", err instanceof Error ? err.message : err);
    }
  }

  get resourceMetadataUrl(): string {
    return `${this.o.baseUrl}/.well-known/oauth-protected-resource`;
  }

  /** RFC 9728: where MCP clients learn which authorization server protects /mcp. */
  protectedResourceMetadata() {
    return {
      resource: `${this.o.baseUrl}/mcp`,
      authorization_servers: [this.o.baseUrl],
      bearer_methods_supported: ["header"],
      resource_name: "Agentic storefront (SAP Commerce)",
    };
  }

  /** RFC 8414 authorization server metadata. */
  authorizationServerMetadata() {
    const b = this.o.baseUrl;
    return {
      issuer: b,
      authorization_endpoint: `${b}/mcp/oauth/authorize`,
      token_endpoint: `${b}/mcp/oauth/token`,
      registration_endpoint: `${b}/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["shop"],
    };
  }

  /** RFC 7591 dynamic client registration (public clients only). */
  register(body: unknown): Record<string, unknown> {
    const b = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown };
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === "string") : [];
    if (!uris.length || uris.length > 5 || !uris.every(allowedRedirect)) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be 1-5 https URLs, or http://localhost URLs");
    }
    if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== "none") {
      throw new OAuthError("invalid_client_metadata", "only public clients (token_endpoint_auth_method none) with PKCE are supported");
    }
    const name = typeof b.client_name === "string" && b.client_name.trim() ? b.client_name.trim().slice(0, 80) : "MCP client";
    const c: RegisteredClient = { clientId: `mcp-${randomUUID()}`, name, redirectUris: uris, createdAt: this.now() };
    this.sweep();
    if (this.clients.size >= MAX_CLIENTS) this.dropUnusedClients(this.clients.size - MAX_CLIENTS + 1);
    if (this.clients.size >= MAX_CLIENTS) throw new OAuthError("temporarily_unavailable", "Too many registered clients; try again later", 503);
    this.clients.set(c.clientId, c);
    this.persist();
    return {
      client_id: c.clientId,
      client_name: c.name,
      redirect_uris: c.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(c.createdAt / 1000),
    };
  }

  /**
   * GET /mcp/oauth/authorize: checks the MCP client's request, then sends the user to the Commerce
   * login. Returns the URL to redirect to. Client errors that can't be returned to a trusted
   * redirect URI throw (shown as a plain error page, never redirected).
   */
  authorize(q: URLSearchParams): AuthorizeResult {
    const client = this.clients.get(q.get("client_id") ?? "");
    if (!client) throw new OAuthError("invalid_client", "Unknown client_id: register the client first", 400);
    const redirectUri = q.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
    if (!client.redirectUris.includes(redirectUri)) throw new OAuthError("invalid_request", "redirect_uri isn't registered for this client", 400);
    const back = (error: string, description: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set("error", error);
      u.searchParams.set("error_description", description);
      if (q.get("state")) u.searchParams.set("state", q.get("state")!);
      return { location: u.toString() };
    };
    if (q.get("response_type") !== "code") return back("unsupported_response_type", "response_type must be code");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[\w-]{43,128}$/.test(challenge)) return back("invalid_request", "PKCE with code_challenge_method S256 is required");
    this.sweep();
    if (this.pending.size >= MAX_PENDING) return back("temporarily_unavailable", "Too many sign-ins in progress; try again shortly");
    const id = token();
    const csrf = token();
    this.pending.set(id, { clientId: client.clientId, redirectUri, challenge, ...(q.get("state") ? { state: q.get("state")! } : {}), expiresAt: this.now() + PENDING_TTL_MS, csrf, consented: false });
    // Our own consent page first: Commerce's can only show "agent_mcp", not which app is asking.
    return { consent: { request: id, csrf, clientName: client.name, redirectUri } };
  }

  /**
   * POST /mcp/oauth/consent: the user approved or cancelled on our consent page. The form's one-time
   * token must match the page's SameSite=Strict cookie, so only that browser tab can answer.
   * Approve: on to the Commerce login. Cancel: back to the client with access_denied.
   */
  consent(form: URLSearchParams, cookieToken: string | undefined): string {
    const id = form.get("request") ?? "";
    const p = this.pending.get(id);
    if (!p || p.expiresAt < this.now()) throw new OAuthError("invalid_request", "This sign-in expired. Start again from your assistant.", 400);
    const csrf = form.get("csrf") ?? "";
    if (!cookieToken || !sameHash(hash(csrf), hash(p.csrf)) || !sameHash(hash(cookieToken), hash(p.csrf))) {
      throw new OAuthError("access_denied", "This approval didn't come from the sign-in page. Start again from your assistant.", 403);
    }
    if (form.get("decision") !== "approve") {
      this.pending.delete(id);
      const u = new URL(p.redirectUri);
      u.searchParams.set("error", "access_denied");
      u.searchParams.set("error_description", "The user cancelled the sign-in.");
      if (p.state) u.searchParams.set("state", p.state);
      return u.toString();
    }
    p.consented = true;
    p.csrf = token(); // one use
    const login = new URL("/authorizationserver/oauth/authorize", this.o.commerceOrigin);
    login.searchParams.set("response_type", "code");
    login.searchParams.set("client_id", this.o.client.id);
    login.searchParams.set("redirect_uri", this.callbackUrl);
    login.searchParams.set("scope", "basic");
    login.searchParams.set("state", id);
    return login.toString();
  }

  /** The consent page: which app (its own, unverified name), where it sends the user back, what it may do. */
  consentPage(c: { request: string; csrf: string; clientName: string; redirectUri: string }): string {
    const back = new URL(c.redirectUri);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(back.hostname);
    const store = esc(this.o.storeName ?? "this store");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect an assistant</title><style>
body{font:15px/1.5 system-ui,sans-serif;color:#1d2530;background:#f4f6f8;margin:0;padding:24px}
main{max-width:460px;margin:0 auto;background:#fff;border:1px solid #d9dee3;border-radius:10px;padding:24px}
h1{font-size:20px;margin:0 0 12px}.app{font-weight:600}.where{font-family:ui-monospace,monospace;background:#f4f6f8;padding:2px 6px;border-radius:4px;word-break:break-all}
.warn{background:#fff6e5;border:1px solid #f0c36d;border-radius:6px;padding:8px 10px;font-size:14px}ul{padding-left:20px}
.actions{display:flex;gap:10px;margin-top:18px}button{font:inherit;padding:9px 16px;border-radius:6px;border:1px solid #0a6ed1;cursor:pointer}
.approve{background:#0a6ed1;color:#fff}.cancel{background:#fff;color:#0a6ed1}</style></head><body><main>
<h1>Connect an assistant to ${store}?</h1>
<p>An app calling itself <span class="app">${esc(c.clientName)}</span> wants to use ${store} as you. <small>(The app chose this name; it isn't verified.)</small></p>
<p>After you sign in, you'll be sent back to:<br><span class="where">${esc(back.origin + back.pathname)}</span></p>
${local ? "" : `<p class="warn">Only continue if you started this from an assistant you trust and this is its address. If you didn't, choose Cancel.</p>`}
<p>If you approve, it can:</p><ul><li>search products and check stock</li><li>see and change your cart</li><li>see your orders, returns and support tickets</li></ul>
<p>It can't place, cancel or approve anything by itself: you confirm those on ${store}. You can remove it any time under My Account &rsaquo; Connected Assistants.</p>
<form method="post" action="/mcp/oauth/consent"><input type="hidden" name="request" value="${esc(c.request)}"><input type="hidden" name="csrf" value="${esc(c.csrf)}">
<div class="actions"><button class="approve" name="decision" value="approve" type="submit">Approve and sign in</button><button class="cancel" name="decision" value="cancel" type="submit">Cancel</button></div></form>
</main></body></html>`;
  }

  private get callbackUrl(): string {
    return `${this.o.baseUrl}/mcp/oauth/callback`;
  }

  /**
   * GET /mcp/oauth/callback: Commerce sends the user back with its code. Exchange it (with the
   * agent_mcp secret), create the grant, and return the MCP client's redirect with our own code.
   */
  async callback(q: URLSearchParams): Promise<string> {
    const p = this.pending.get(q.get("state") ?? "");
    if (!p || p.expiresAt < this.now()) throw new OAuthError("invalid_request", "This sign-in link expired. Start again from your assistant.", 400);
    if (!p.consented) throw new OAuthError("access_denied", "This sign-in wasn't approved on the consent page. Start again from your assistant.", 400);
    this.pending.delete(q.get("state")!);
    const back = (params: Record<string, string>) => {
      const u = new URL(p.redirectUri);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (p.state) u.searchParams.set("state", p.state);
      return u.toString();
    };
    if (q.get("error")) return back({ error: "access_denied", error_description: "The sign-in at the store was cancelled or refused." });
    const code = q.get("code");
    if (!code) return back({ error: "server_error", error_description: "The store didn't return a sign-in code." });

    const t = await this.o.occ.oauthToken({ grant_type: "authorization_code", code, redirect_uri: this.callbackUrl, client_id: this.o.client.id, client_secret: this.o.client.secret });
    const uid = await this.o.whoIs(t.access_token);
    if (!uid) return back({ error: "server_error", error_description: "Couldn't tell which store account signed in." });
    const client = this.clients.get(p.clientId);
    const now = this.now();
    const grant: Grant = {
      id: randomUUID(),
      clientId: p.clientId,
      clientName: client?.name ?? "MCP client",
      uid,
      createdAt: now,
      lastUsedAt: now,
      commerce: { accessToken: t.access_token, ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), expiresAt: now + (t.expires_in ?? 3600) * 1000 },
      accessExpiresAt: 0,
      refreshExpiresAt: 0,
    };
    this.grants.set(grant.id, grant);
    const ours = token();
    this.codes.set(hash(ours), { grantId: grant.id, clientId: p.clientId, redirectUri: p.redirectUri, challenge: p.challenge, expiresAt: now + CODE_TTL_MS });
    return back({ code: ours });
  }

  /** POST /mcp/oauth/token: authorization_code (+ PKCE verifier) or refresh_token (rotated). */
  async token(form: URLSearchParams): Promise<Record<string, unknown>> {
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const key = hash(form.get("code") ?? "");
      const c = this.codes.get(key);
      this.codes.delete(key); // single use, even when the request fails
      if (!c || c.expiresAt < this.now()) throw new OAuthError("invalid_grant", "The code is invalid or expired");
      if (form.get("client_id") !== c.clientId) throw new OAuthError("invalid_grant", "The code was issued to another client");
      if ((form.get("redirect_uri") ?? c.redirectUri) !== c.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match");
      const verifier = form.get("code_verifier") ?? "";
      if (!/^[\w.~-]{43,128}$/.test(verifier) || b64url(createHash("sha256").update(verifier).digest()) !== c.challenge) {
        throw new OAuthError("invalid_grant", "PKCE verification failed");
      }
      const g = this.grants.get(c.grantId);
      if (!g) throw new OAuthError("invalid_grant", "The sign-in was revoked");
      return this.issue(g);
    }
    if (grantType === "refresh_token") {
      const g = this.grantFor(this.byRefresh, form.get("refresh_token") ?? "", (x) => x.refreshExpiresAt);
      if (!g || (form.get("client_id") && form.get("client_id") !== g.clientId)) throw new OAuthError("invalid_grant", "The refresh token is invalid, expired or revoked");
      return this.issue(g);
    }
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }

  /** New access + refresh tokens for a grant; the previous pair stops working (rotation). */
  private issue(g: Grant): Record<string, unknown> {
    if (g.accessHash) this.byAccess.delete(g.accessHash);
    if (g.refreshHash) this.byRefresh.delete(g.refreshHash);
    const access = token();
    const refresh = token();
    const now = this.now();
    g.accessHash = hash(access);
    g.refreshHash = hash(refresh);
    g.accessExpiresAt = now + ACCESS_TTL_MS;
    g.refreshExpiresAt = now + REFRESH_TTL_MS;
    this.byAccess.set(g.accessHash, g.id);
    this.byRefresh.set(g.refreshHash, g.id);
    this.persist();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: "shop" };
  }

  private grantFor(index: Map<string, string>, raw: string, expiry: (g: Grant) => number): Grant | undefined {
    if (!raw) return undefined;
    const h = hash(raw);
    const id = index.get(h);
    const g = id ? this.grants.get(id) : undefined;
    if (!g || expiry(g) < this.now()) return undefined;
    const stored = index === this.byAccess ? g.accessHash : g.refreshHash;
    return stored && sameHash(stored, h) ? g : undefined;
  }

  /**
   * The grant behind an MCP request's bearer token, with a usable Commerce token (refreshed
   * here when it's about to expire). Undefined = send 401 so the client signs in again.
   */
  async authenticate(bearer: string | undefined): Promise<Grant | undefined> {
    const g = this.grantFor(this.byAccess, bearer ?? "", (x) => x.accessExpiresAt);
    if (!g) return undefined;
    if (g.commerce.expiresAt - COMMERCE_SKEW_MS < this.now()) {
      if (!g.commerce.refreshToken) return undefined;
      try {
        const t = await this.o.occ.oauthToken({ grant_type: "refresh_token", refresh_token: g.commerce.refreshToken, client_id: this.o.client.id, client_secret: this.o.client.secret });
        g.commerce = { accessToken: t.access_token, refreshToken: t.refresh_token ?? g.commerce.refreshToken, expiresAt: this.now() + (t.expires_in ?? 3600) * 1000 };
        this.persist();
      } catch {
        return undefined; // Commerce refused (revoked or expired): the user signs in again
      }
    }
    g.lastUsedAt = this.now();
    this.persist();
    return g;
  }

  /** The grants a user has given, newest first (Phase 4c "Connected assistants"). */
  grantsFor(uid: string): Grant[] {
    return [...this.grants.values()].filter((g) => g.uid === uid && g.accessHash).sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * The user withdraws a grant (Phase 4c): this service's tokens stop at once, and the Commerce
   * token behind it is revoked at the store too (best effort: if the store can't be reached, nobody
   * holds that token any more anyway, and it expires within the hour).
   */
  async withdraw(grantId: string): Promise<boolean> {
    const g = this.grants.get(grantId);
    if (!g || !this.revoke(grantId)) return false;
    await this.o.occ.revokeToken(g.commerce.accessToken).catch((err) => console.warn("[mcp-oauth] Commerce token revoke failed:", err instanceof Error ? err.message : err));
    return true;
  }

  /** Ends a grant: its tokens stop working at once. */
  revoke(grantId: string): boolean {
    const g = this.grants.get(grantId);
    if (!g) return false;
    if (g.accessHash) this.byAccess.delete(g.accessHash);
    if (g.refreshHash) this.byRefresh.delete(g.refreshHash);
    this.grants.delete(grantId);
    this.persist();
    return true;
  }

  private sweep() {
    const now = this.now();
    for (const [k, v] of this.pending) if (v.expiresAt < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt < now) this.codes.delete(k);
    for (const [k, g] of this.grants) if (g.refreshExpiresAt && g.refreshExpiresAt < now && g.accessExpiresAt < now) this.revoke(k);
    // Registered clients that never signed anyone in (abandoned or junk registrations).
    const used = new Set([...this.grants.values()].map((g) => g.clientId));
    const pendingFor = new Set([...this.pending.values()].map((p) => p.clientId));
    let dropped = false;
    for (const [id, c] of this.clients) {
      if (!used.has(id) && !pendingFor.has(id) && now - c.createdAt > UNUSED_CLIENT_TTL_MS) {
        this.clients.delete(id);
        dropped = true;
      }
    }
    if (dropped) this.persist();
  }

  /** Drops up to n registered clients that have no sign-ins, oldest first (never one in use). */
  private dropUnusedClients(n: number) {
    const used = new Set([...this.grants.values()].map((g) => g.clientId));
    const pendingFor = new Set([...this.pending.values()].map((p) => p.clientId));
    const unused = [...this.clients.values()].filter((c) => !used.has(c.clientId) && !pendingFor.has(c.clientId)).sort((a, b) => a.createdAt - b.createdAt);
    for (const c of unused.slice(0, n)) this.clients.delete(c.clientId);
    this.persist();
  }

  // ---- HTTP ----

  /** Handles the OAuth and discovery routes; false when the path isn't one of them. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, readBody: () => Promise<string>): Promise<boolean> {
    const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra }).end(JSON.stringify(body));
    const fail = (err: unknown) => {
      if (err instanceof OAuthError) return json(err.status, { error: err.code, error_description: err.description });
      console.error("[mcp-oauth]", err instanceof Error ? err.message : err);
      return json(500, { error: "server_error", error_description: "Sign-in failed at the store. Try again." });
    };
    const page = (status: number, text: string) =>
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(text);
    try {
      if (req.method === "GET" && (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp")) {
        json(200, this.protectedResourceMetadata());
      } else if (req.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/oauth-authorization-server/mcp")) {
        json(200, this.authorizationServerMetadata());
      } else if (req.method === "POST" && url.pathname === "/mcp/oauth/register") {
        json(201, this.register(JSON.parse((await readBody()) || "{}")));
      } else if (req.method === "GET" && url.pathname === "/mcp/oauth/authorize") {
        try {
          const r = this.authorize(url.searchParams);
          if ("location" in r) {
            res.writeHead(302, { location: r.location, "cache-control": "no-store" }).end();
          } else {
            const secure = this.o.baseUrl.startsWith("https:") ? "; Secure" : "";
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "set-cookie": `${CONSENT_COOKIE}=${r.consent.csrf}; Path=/mcp/oauth; Max-Age=${PENDING_TTL_MS / 1000}; HttpOnly; SameSite=Strict${secure}`,
              // Never framed (clickjacking); nothing loaded from elsewhere.
              "x-frame-options": "DENY",
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
              "referrer-policy": "no-referrer",
            }).end(this.consentPage(r.consent));
          }
        } catch (err) {
          if (err instanceof OAuthError) page(err.status, `Sign-in can't start: ${err.description}`);
          else throw err;
        }
      } else if (req.method === "POST" && url.pathname === "/mcp/oauth/consent") {
        try {
          const location = this.consent(new URLSearchParams(await readBody()), cookieValue(req.headers.cookie, CONSENT_COOKIE));
          res.writeHead(303, { location, "cache-control": "no-store", "set-cookie": `${CONSENT_COOKIE}=; Path=/mcp/oauth; Max-Age=0; HttpOnly; SameSite=Strict` }).end();
        } catch (err) {
          if (err instanceof OAuthError) page(err.status, err.description);
          else throw err;
        }
      } else if (req.method === "GET" && url.pathname === "/mcp/oauth/callback") {
        try {
          res.writeHead(302, { location: await this.callback(url.searchParams), "cache-control": "no-store" }).end();
        } catch (err) {
          if (err instanceof OAuthError) page(err.status, err.description);
          else throw err;
        }
      } else if (req.method === "POST" && url.pathname === "/mcp/oauth/token") {
        json(200, await this.token(new URLSearchParams(await readBody())));
      } else {
        return false;
      }
    } catch (err) {
      fail(err);
    }
    return true;
  }
}
