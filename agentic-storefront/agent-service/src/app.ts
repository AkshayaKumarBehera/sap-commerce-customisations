import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { answerWithoutModel } from "./agent/direct.ts";
import { HealthMonitor } from "./agent/health.ts";
import { LlmCallError, runTurn, type AgentDeps, type AgentEvent } from "./agent/loop.ts";
import { chooseRoute, directReason, llmFailureReason } from "./agent/router.ts";
import { RateLimiter } from "./agent/ratelimit.ts";
import { isLoopbackHost, type Config } from "./config.ts";
import { McpOAuth } from "./mcp/oauth.ts";
import { EncryptedStore } from "./mcp/store.ts";
import { ProactiveEvents } from "./proactive/events.ts";
import { Inbox } from "./proactive/inbox.ts";
import { McpEndpoint } from "./mcp/server.ts";
import { record, SessionStore } from "./agent/session.ts";
import { OccError } from "./occ/client.ts";
import { adoptCart } from "./tools/cart.ts";

const PANEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../chat-panel");
const MAX_BODY_BYTES = 16 * 1024;
/** Spartacus product route, with the same code characters the tools accept. */
const PRODUCT_PATH = /^\/product\/[\w.%-]{1,64}$/;

const ChatRequest = z.object({
  sessionId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(2000),
  /**
   * The storefront's anonymous cart guid, so the agent adds to the cart the
   * shopper already has. Other ids (a signed-in cart code) are accepted and
   * ignored: a signed-in cart is always resolved from OCC with the token.
   */
  cartId: z.string().max(64).regex(/^[\w-]+$/).optional(),
  /** Spoken by the shopper, reply read aloud (the panel's voice mode): keep the answer short. */
  voice: z.boolean().optional(),
});

const ConfirmRequest = z.object({
  sessionId: z.string().uuid(),
  confirmationId: z.string().uuid(),
  decision: z.enum(["confirm", "cancel"]),
});

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "demo.html", type: "text/html; charset=utf-8" },
  "/panel/agent-panel.js": { file: "agent-panel.js", type: "text/javascript; charset=utf-8" },
};

function cors(req: IncomingMessage, res: ServerResponse, allowed: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  // Browsers send Origin on same-origin POSTs too (the bundled demo page).
  if (URL.canParse(origin) && new URL(origin).host === req.headers.host) return true;
  if (allowed.includes("*") || allowed.includes(origin)) {
    res.setHeader("access-control-allow-origin", allowed.includes("*") ? "*" : origin);
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    return true;
  }
  return false;
}

/** The caller's address: the socket's, or the first X-Forwarded-For hop when a trusted proxy sits in front. */
export function clientAddress(req: IncomingMessage, cfg: Pick<Config, "trustProxy">): string {
  const forwarded = cfg.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() : "";
  return forwarded || req.socket.remoteAddress || "unknown";
}

/** A request from this machine that didn't come through a proxy. */
function isLocalRequest(req: IncomingMessage): boolean {
  return !req.headers["x-forwarded-for"] && isLoopbackHost((req.socket.remoteAddress ?? "").replace(/^::ffff:/, ""));
}

/** Reached this service over HTTPS: directly, or via a trusted proxy that says so. */
function isHttps(req: IncomingMessage, cfg: Pick<Config, "trustProxy">): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  return Boolean(cfg.trustProxy) && String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim() === "https";
}

const MCP_MAX_BODY_BYTES = 256 * 1024;
const OAUTH_RATE_LIMIT_PER_MIN = 30;
/** /api/confirmations/<uuid> (GET: the card) and /api/confirmations/<uuid>/decision (POST). */
/** POST /api/events/<kind>: Commerce webhooks (Phase 5b). */
const EVENTS_PATH = /^\/api\/events\/(order|stock|cart)$/;
/** POST /api/mcp/grants/<uuid>/revoke: the user withdraws an assistant's access. */
const GRANT_REVOKE_PATH = /^\/api\/mcp\/grants\/([0-9a-f-]{36})\/revoke$/;
const CONFIRMATION_PATH = /^\/api\/confirmations\/([0-9a-f-]{36})(\/decision)?$/;

async function readText(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7) : undefined;
}

/** OCC uid per access token (hashed), so a session can be tied to one shopper. */
class PrincipalCache {
  private readonly byToken = new Map<string, { uid: string; at: number }>();
  constructor(
    private readonly occ: AgentDeps["occ"],
    /** Who the token belongs to: /users/current on B2C; B2B channels refuse it and serve /orgUsers/current. */
    private readonly mePath = "/users/current",
    private readonly ttlMs = 5 * 60_000,
  ) {}

  /** "anonymous" without a token; undefined when it can't be told right now (Commerce unreachable). */
  async resolve(token: string | undefined): Promise<string | undefined> {
    if (!token) return "anonymous";
    const key = createHash("sha256").update(token).digest("hex");
    const hit = this.byToken.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.uid;
    let uid: string;
    try {
      uid = (await this.occ.get<{ uid?: string }>(this.mePath, { fields: "uid" }, { accessToken: token })).uid ?? `token:${key}`;
    } catch (err) {
      // Rejected token: bind to the token itself; OCC rejects the tool calls anyway.
      // Anything else (Commerce down): unknown for now, not cached.
      if (!(err instanceof OccError) || (err.status !== 401 && err.status !== 403)) return undefined;
      uid = `token:${key}`;
    }
    if (this.byToken.size > 5000) this.byToken.clear();
    this.byToken.set(key, { uid, at: Date.now() });
    return uid;
  }
}

export function createApp(deps: AgentDeps & { health?: HealthMonitor }): Server {
  const sessions = new SessionStore(deps.cfg.sessionTtlMs);
  const principals = new PrincipalCache(deps.occ, deps.cfg.siteChannel === "b2b" ? "/orgUsers/current" : "/users/current");
  const limiter = new RateLimiter(deps.cfg.rateLimitPerMinute);
  /** False (and a 429 sent) when this shopper, or this guest's address, is over the per-minute limit. */
  const withinLimit = (req: IncomingMessage, res: ServerResponse, principal: string | undefined): boolean => {
    const key = principal && principal !== "anonymous" ? `user:${principal}` : `addr:${clientAddress(req, deps.cfg)}`;
    if (limiter.allow(key)) return true;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "60" }).end(JSON.stringify({ error: "Too many messages in a short time. Wait a minute and try again." }));
    return false;
  };
  /** Sign-in routes for outside assistants (/mcp/oauth/*): per address, so registrations and sign-ins can't be flooded. */
  const oauthLimiter = new RateLimiter(OAUTH_RATE_LIMIT_PER_MIN);
  const health = deps.health ?? new HealthMonitor(deps.occ, deps.cfg.llmCooldownMs);
  const index = Boolean(deps.cfg.chromaUrl);

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: z.infer<typeof ChatRequest>;
    try {
      body = ChatRequest.parse(await readJson(req));
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid request" }));
      return;
    }

    const token = bearer(req);
    const principal = await principals.resolve(token);
    if (!withinLimit(req, res, principal)) return;
    let session = sessions.getOrCreate(body.sessionId);
    // A signed-in conversation continues only for that same, verified shopper. When Commerce can't say
    // who the token belongs to (it's down), don't carry on someone's session on an unverified request.
    if (principal === undefined && session.principal) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "30" }).end(JSON.stringify({ error: "We can't check your sign-in right now. Please try again in a moment." }));
      return;
    }
    // Signing in keeps the conversation (and merges the guest cart). Signing out
    // or switching accounts starts a new one, so no shopper sees another's history or cart.
    if (principal && session.principal && session.principal !== principal) session = sessions.getOrCreate(undefined);
    if (session.busy) {
      res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "turn in progress" }));
      return;
    }
    session.busy = true;
    if (principal && principal !== "anonymous") session.principal ??= principal;
    adoptCart(session.cart, body.cartId);

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let replyText = "";
    const emit = (e: AgentEvent) => {
      if (e.type === "text") replyText += e.delta;
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };

    emit({ type: "session", sessionId: session.id });
    record(session, { from: "shopper", text: body.message });
    const occReq = { accessToken: token };
    try {
      const commerceUp = await health.commerceUp();
      const route = chooseRoute({ llmUp: health.llmUp(), commerceUp, index });
      console.log(`[route] session=${session.id} ${route} (model ${health.llmUp() ? "up" : "down"}, commerce ${commerceUp ? "up" : "down"})`);
      if (route === "agent" || route === "agent_index_only") {
        // The last cart change this turn, so a failure after it can say what already happened.
        let cartChange: Extract<AgentEvent, { type: "cart_changed" }> | undefined;
        let cardShown = false;
        const turnEmit = (e: AgentEvent) => {
          if (e.type === "cart_changed") cartChange = e;
          if (e.type === "ui" && e.block.type === "confirm") cardShown = true;
          emit(e);
        };
        try {
          await runTurn(turnDeps, session, body.message, occReq, turnEmit, { voice: body.voice === true });
          health.llmSucceeded();
        } catch (err) {
          if (!(err instanceof LlmCallError)) throw err;
          // The model failed: answer this message from the catalog instead, and
          // skip the model for the cooldown so the next messages don't wait on it.
          const reason = llmFailureReason(err.cause);
          health.llmFailed(reason);
          if (cardShown) {
            // The confirmation card is complete and still valid: the shopper can act on it.
            console.warn(`[route] session=${session.id} model failed (${reason}) after a confirmation card; stopping the turn:`, err.cause);
            emit({
              type: "notice",
              level: "info",
              text: "Nothing has been done yet. Review the confirmation card above and press its button if everything is right, or Cancel.",
            });
          } else if (cartChange) {
            // Part of the request already ran (the cart changed), so a catalog search
            // would hide that. Say what's done and leave the rest to the shopper.
            console.warn(`[route] session=${session.id} model failed (${reason}) after a cart change; stopping the turn:`, err.cause);
            const units = cartChange.totalUnits;
            emit({
              type: "notice",
              level: "warn",
              text: `The assistant stopped partway through: your cart was updated and now has ${units} ${units === 1 ? "item" : "items"}, but the rest of your request wasn't done. Check the cart above, then ask again in a minute.`,
            });
          } else {
            console.warn(`[route] session=${session.id} model failed (${reason}), answering from the catalog:`, err.cause);
            const up = await health.commerceUp();
            await answerWithoutModel(deps, body.message, occReq, emit, { commerceUp: up, reason: directReason(reason, up) });
          }
        }
      } else if (route === "catalog_direct") {
        await answerWithoutModel(deps, body.message, occReq, emit, { commerceUp, reason: directReason((await health.snapshot()).llmReason, commerceUp) });
      } else {
        emit({ type: "error", message: "The assistant and the store catalog are both unavailable right now. Please try again in a few minutes." });
      }
      emit({ type: "done" });
    } catch (err) {
      console.error(`[chat] session=${session.id}`, err);
      emit({ type: "error", message: "Something went wrong. Please try again." });
    } finally {
      record(session, { from: "assistant", text: replyText });
      session.busy = false;
      res.end();
    }
  }

  /**
   * The shopper pressed Confirm or Cancel on a confirmation card. The action
   * runs here, through the registry, never through the model; the reply is a
   * fixed template with the store's figures. The model hears about it at the
   * start of the next turn (session.notes).
   */
  async function confirm(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: z.infer<typeof ConfirmRequest>;
    try {
      body = ConfirmRequest.parse(await readJson(req));
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid request" }));
      return;
    }
    const session = sessions.get(body.sessionId);
    if (!session) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "This conversation has expired. Ask the assistant again." }));
      return;
    }
    const token = bearer(req);
    const principal = await principals.resolve(token);
    if (!withinLimit(req, res, principal)) return;
    if (!principal || !session.principal || principal !== session.principal) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Sign in with the account this was prepared for." }));
      return;
    }
    if (session.busy) {
      res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "turn in progress" }));
      return;
    }
    session.busy = true;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    const emit = (e: AgentEvent) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    emit({ type: "session", sessionId: session.id });
    try {
      const tool = `commit:${session.confirmations.get(body.confirmationId)?.tool ?? "place_order"}`;
      if (body.decision === "confirm") emit({ type: "tool", name: tool, status: "start" });
      const outcome = await deps.tools.confirm(body.confirmationId, body.decision, {
        occ: deps.occ,
        req: { accessToken: token },
        cart: session.cart,
        sessionId: session.id,
        ...(session.principal.startsWith("token:") ? {} : { customerUid: session.principal }),
        confirmations: session.confirmations,
        siteChannel: deps.cfg.siteChannel,
        limits: { maxQtyPerLine: deps.cfg.maxQtyPerLine, maxCartValue: deps.cfg.maxCartValue },
      });
      if (body.decision === "confirm") emit({ type: "tool", name: tool, status: outcome.status === "done" ? "done" : "error" });
      if (outcome.status === "done") {
        const { output, repeated } = outcome;
        for (const p of output.prices) session.knownAmounts.add(p);
        if (output.ui) emit({ type: "ui", block: output.ui });
        const c = output.cartChanged;
        if (c && !repeated) emit({ type: "cart_changed", userId: c.userId, cartId: c.cartId, totalUnits: c.totalUnits });
        const receipt = output.receipt!;
        emit({ type: "text", delta: repeated ? receipt.repeatText : receipt.text });
        record(session, { from: "assistant", text: repeated ? receipt.repeatText : receipt.text });
        if (!repeated) session.notes.push(receipt.note);
      } else if (outcome.status === "cancelled") {
        emit({ type: "text", delta: outcome.text });
        record(session, { from: "assistant", text: outcome.text });
        session.notes.push(outcome.note);
      } else {
        emit({ type: "notice", level: "warn", text: outcome.reason });
        session.notes.push(`The shopper pressed Confirm, but nothing was done: ${outcome.reason}`);
      }
      emit({ type: "done" });
    } catch (err) {
      console.error(`[confirm] session=${session.id}`, err);
      emit({ type: "error", message: "Something went wrong. Check your orders and returns before trying again." });
    } finally {
      session.busy = false;
      res.end();
    }
  }

  // MCP (Phase 4): external assistants sign in through the OAuth front and call the same tools.
  const mcpOAuth = deps.cfg.mcpClient
    ? new McpOAuth({
        baseUrl: deps.cfg.publicBaseUrl,
        commerceOrigin: new URL(deps.cfg.occBaseUrl).origin,
        client: deps.cfg.mcpClient,
        storeName: deps.cfg.baseSite,
        occ: deps.occ,
        ...(deps.cfg.mcpStore ? { store: new EncryptedStore(deps.cfg.mcpStore.path, deps.cfg.mcpStore.key) } : {}),
        whoIs: async (t) => {
          const uid = await principals.resolve(t);
          return uid && uid !== "anonymous" && !uid.startsWith("token:") ? uid : undefined;
        },
      })
    : undefined;
  // Proactive assistant (Phase 5b): Commerce events -> per-user inbox, shown in the chat panel.
  const inbox = new Inbox(deps.cfg.inboxStore ? new EncryptedStore(deps.cfg.inboxStore.path, deps.cfg.inboxStore.key) : undefined);
  const proactive = new ProactiveEvents(deps.cfg, deps.occ, inbox);
  const turnDeps = { ...deps, onWatch: (uid: string, code: string, on: boolean) => inbox.watch(uid, code, on) };
  const idleMs = deps.cfg.idleCartHours * 3_600_000;
  const idleTimer = setInterval(() => proactive.sweepIdleCarts(idleMs), Math.min(Math.max(idleMs / 4, 60_000), 600_000));
  const stockRetryTimer = setInterval(() => {
    if (inbox.pendingStock.size) proactive.retryPendingStock().catch((err) => console.error("[proactive] stock retry:", err instanceof Error ? err.message : err));
  }, 60_000);
  idleTimer.unref();
  stockRetryTimer.unref();

  /** POST /api/events/{order|stock|cart} from Commerce webhooks (Basic auth with the shared credential). */
  async function events(req: IncomingMessage, res: ServerResponse, kind: string): Promise<void> {
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const auth = deps.cfg.webhookAuth;
    if (!auth) return json(404, { error: "events are not enabled" });
    // The Basic credential must not cross a network in clear text: HTTPS, or Commerce on this machine.
    if (!isHttps(req, deps.cfg) && !isLocalRequest(req)) return json(403, { error: "events must be sent over HTTPS" });
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString("utf8");
    const want = `${auth.user}:${auth.password}`;
    if (given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) {
      return json(401, { error: "unauthorized" });
    }
    let body: unknown;
    try {
      body = JSON.parse((await readText(req, MCP_MAX_BODY_BYTES)) || "{}");
    } catch {
      return json(400, { error: "invalid JSON" });
    }
    const result = kind === "order" ? proactive.order(body) : kind === "stock" ? await proactive.stock(body) : proactive.cart(body);
    console.log(`[events] ${kind}: ${result}`);
    json(202, { result });
  }

  /** GET /api/inbox and POST /api/inbox/read for the chat panel (the user's own messages only). */
  async function inboxApi(req: IncomingMessage, res: ServerResponse, read: boolean): Promise<void> {
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    const token = bearer(req);
    const principal = token ? await principals.resolve(token) : undefined;
    if (!withinLimit(req, res, principal)) return;
    if (!principal || principal === "anonymous" || principal.startsWith("token:")) return json(401, { error: "Sign in to see your messages." });
    if (read) {
      let ids: string[] | undefined;
      try {
        ids = z.object({ ids: z.array(z.string().uuid()).max(100).optional() }).parse(JSON.parse((await readText(req)) || "{}")).ids;
      } catch {
        return json(400, { error: "invalid request" });
      }
      return json(200, { marked: inbox.markRead(principal, ids) });
    }
    await proactive.refreshApprovals(principal, token!);
    const messages = inbox.list(principal);
    return json(200, { messages, unread: messages.filter((m) => !m.read).length });
  }

  const mcp = mcpOAuth ? new McpEndpoint({ cfg: deps.cfg, occ: deps.occ, tools: deps.tools, oauth: mcpOAuth }) : undefined;

  /**
   * The storefront confirm page (Phase 4b): an assistant proposed an action over MCP, and the
   * signed-in user reviews and decides it on the storefront. Only the account the proposal was made
   * for sees or decides it; the commit uses that user's own storefront token.
   */
  async function confirmationPage(req: IncomingMessage, res: ServerResponse, id: string, action: "view" | "decide"): Promise<void> {
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    const token = bearer(req);
    if (!token) return json(401, { error: "Sign in to review this." });
    const principal = await principals.resolve(token);
    if (!withinLimit(req, res, principal)) return;
    const found = mcp?.find(id);
    if (!found) return json(404, { error: "This confirmation link isn't valid any more. Ask your assistant to prepare it again." });
    const c = found.confirmation;
    if (!principal || principal === "anonymous" || principal.startsWith("token:") || c.principal !== principal) {
      return json(403, { error: "This was prepared for a different account. Sign in with the account you use with your assistant." });
    }
    if (action === "view") {
      const expired = c.state === "pending" && Date.now() > c.expiresAt;
      return json(200, {
        card: c.card,
        state: expired ? "expired" : c.state,
        ...(c.state === "done" && c.result?.receipt ? { result: c.result.receipt.text } : {}),
        ...(c.state === "cancelled" ? { result: c.onCancel.text } : {}),
      });
    }
    let decision: "confirm" | "cancel";
    try {
      decision = z.object({ decision: z.enum(["confirm", "cancel"]) }).parse(JSON.parse((await readText(req)) || "{}")).decision;
    } catch {
      return json(400, { error: "invalid request" });
    }
    const outcome = await mcp!.decide(id, decision, { req: { accessToken: token }, customerUid: principal });
    if (!outcome) return json(404, { error: "This confirmation link isn't valid any more." });
    if (outcome.status === "done") {
      const r = outcome.output.receipt!;
      return json(200, { status: "done", text: outcome.repeated ? r.repeatText : r.text, ...(outcome.output.ui ? { ui: outcome.output.ui } : {}) });
    }
    if (outcome.status === "cancelled") return json(200, { status: "cancelled", text: outcome.text });
    return json(409, { status: "refused", text: outcome.reason });
  }

  /**
   * "Connected assistants" (Phase 4c): the signed-in user's MCP grants, and withdrawing one.
   * Storefront token only; a user sees and withdraws only their own grants.
   */
  async function grantsApi(req: IncomingMessage, res: ServerResponse, revokeId?: string): Promise<void> {
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    const token = bearer(req);
    const principal = token ? await principals.resolve(token) : undefined;
    if (!withinLimit(req, res, principal)) return;
    if (!principal || principal === "anonymous" || principal.startsWith("token:")) return json(401, { error: "Sign in to see your connected assistants." });
    if (!mcpOAuth || !mcp) return json(200, { assistants: [] });
    if (revokeId) {
      const g = mcpOAuth.grants.get(revokeId);
      if (!g || g.uid !== principal) return json(404, { error: "Not found." });
      await mcpOAuth.withdraw(revokeId);
      mcp.forget(revokeId);
      return json(200, { revoked: true });
    }
    return json(200, {
      assistants: mcpOAuth.grantsFor(principal).map((g) => ({
        id: g.id,
        name: g.clientName,
        connected: new Date(g.createdAt).toISOString(),
        lastUsed: new Date(g.lastUsedAt).toISOString(),
      })),
    });
  }

  const handler: RequestListener = async (req, res) => {
    try {
      const path0 = (req.url ?? "/").split("?")[0]!;
      if (mcpOAuth && mcp && (path0 === "/mcp" || path0.startsWith("/mcp/") || path0.startsWith("/.well-known/oauth-"))) {
        // Bearer-token API used by MCP clients, including browser-based ones (MCP Inspector):
        // open CORS, no cookies.
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("access-control-allow-headers", "content-type, authorization, mcp-protocol-version, mcp-session-id, last-event-id");
        res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader("access-control-expose-headers", "www-authenticate, mcp-session-id, mcp-protocol-version");
        if (req.method === "OPTIONS") {
          res.writeHead(204).end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        if (path0.startsWith("/mcp/oauth/") && !oauthLimiter.allow(`addr:${clientAddress(req, deps.cfg)}`)) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "60" }).end(JSON.stringify({ error: "slow_down", error_description: "Too many sign-in requests; wait a minute." }));
          return;
        }
        if (await mcpOAuth.handle(req, res, url, () => readText(req))) return;
        if (path0 === "/mcp") {
          const text = req.method === "POST" ? await readText(req, MCP_MAX_BODY_BYTES) : "";
          let body: unknown;
          try {
            body = text ? JSON.parse(text) : undefined;
          } catch {
            res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
            return;
          }
          await mcp.handle(req, res, body);
          return;
        }
        res.writeHead(404).end();
        return;
      }
      if (!cors(req, res, deps.cfg.allowedOrigins)) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
      } else if (req.method === "POST" && url.pathname === "/api/chat") {
        await chat(req, res);
      } else if (req.method === "POST" && url.pathname === "/api/confirm") {
        await confirm(req, res);
      } else if (req.method === "POST" && EVENTS_PATH.test(url.pathname)) {
        await events(req, res, EVENTS_PATH.exec(url.pathname)![1]!);
      } else if (req.method === "GET" && url.pathname === "/api/inbox") {
        await inboxApi(req, res, false);
      } else if (req.method === "POST" && url.pathname === "/api/inbox/read") {
        await inboxApi(req, res, true);
      } else if (req.method === "GET" && url.pathname === "/api/mcp/grants") {
        await grantsApi(req, res);
      } else if (req.method === "POST" && GRANT_REVOKE_PATH.test(url.pathname)) {
        await grantsApi(req, res, GRANT_REVOKE_PATH.exec(url.pathname)![1]);
      } else if (CONFIRMATION_PATH.test(url.pathname) && (req.method === "GET" || req.method === "POST")) {
        const [, id, decide] = CONFIRMATION_PATH.exec(url.pathname)!;
        if (decide && req.method !== "POST") res.writeHead(405).end();
        else if (!decide && req.method !== "GET") res.writeHead(405).end();
        else await confirmationPage(req, res, id!, decide ? "decide" : "view");
      } else if (req.method === "GET" && url.pathname === "/healthz") {
        const snap = await health.snapshot();
        const route = chooseRoute({ llmUp: snap.llm === "up", commerceUp: snap.commerce === "up", index });
        // Up/down for anyone (load balancers); which model, provider and site, and why something is
        // down, only for this machine or a caller with AGENT_HEALTH_TOKEN.
        const token = deps.cfg.healthToken;
        const given = bearer(req);
        const detailed =
          isLocalRequest(req) || (token !== undefined && given !== undefined && given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token)));
        const body = detailed
          ? { ok: true, site: deps.cfg.baseSite, provider: deps.llm.name, model: deps.cfg.model, ...snap, index, route }
          : { ok: true, llm: snap.llm, commerce: snap.commerce, route };
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
      } else if (req.method === "GET" && PRODUCT_PATH.test(url.pathname)) {
        // The panel links to the Spartacus product route; on this service, send
        // those links to the storefront that actually renders the page.
        res.writeHead(302, { location: `${deps.cfg.storefrontUrl}${url.pathname}` }).end();
      } else if (req.method === "GET" && STATIC[url.pathname]) {
        const asset = STATIC[url.pathname]!;
        // no-cache: browsers revalidate, so a panel update reaches storefronts on their next load.
        res.writeHead(200, { "content-type": asset.type, "cache-control": "no-cache" }).end(await readFile(path.join(PANEL_DIR, asset.file)));
      } else {
        res.writeHead(404).end();
      }
    } catch (err) {
      console.error("[http]", err);
      if (!res.headersSent) res.writeHead(500).end();
    }
  };
  // HTTPS when TLS_CERT_FILE/TLS_KEY_FILE are set (an https.Server has the same API as an http.Server).
  const tls = deps.cfg.tls;
  const server: Server = tls
    ? (createHttpsServer({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) }, handler) as unknown as Server)
    : createServer(handler);
  // Save MCP sign-ins on shutdown (changes are otherwise written shortly after they happen).
  server.on("close", () => {
    mcpOAuth?.flush();
    inbox.flush();
    clearInterval(idleTimer);
    clearInterval(stockRetryTimer);
  });
  return server;
}
