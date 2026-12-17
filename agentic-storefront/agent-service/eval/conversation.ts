// Runs one eval case through the real agent entry point (runTurn) with the
// same dependencies server.ts wires up: live OCC, real tools, real model
// settings from .env. Only the HTTP/SSE layer is skipped.
import { existsSync, readFileSync } from "node:fs";
import { Agent, fetch as undiciFetch } from "undici";
import { runTurn, type AgentEvent, type TurnStats } from "../src/agent/loop.ts";
import { systemPrompt } from "../src/agent/prompt.ts";
import { SessionStore } from "../src/agent/session.ts";
import { loadConfig } from "../src/config.ts";
import { createProvider } from "../src/llm/index.ts";
import type { TraceTurn } from "../src/llm/types.ts";
import { OccClient } from "../src/occ/client.ts";
import { fileAudit } from "../src/tools/audit.ts";
import { cartSnapshot } from "../src/tools/cart.ts";
import { createTools } from "../src/tools/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const cfg = loadConfig();
const deps = { cfg, llm: createProvider(cfg), occ: new OccClient(cfg), tools: new ToolRegistry(createTools(cfg), cfg.auditLog ? fileAudit(cfg.auditLog) : undefined) };
const sessions = new SessionStore(cfg.sessionTtlMs);

export type { TraceTurn };

export interface TurnRecord {
  user: string;
  /** Prose the shopper saw this turn. */
  text: string;
  notices: string[];
  latency_s: number;
  stats: TurnStats;
}

export interface ConversationRun {
  model: string;
  models: string[];
  usage: TurnStats["usage"];
  stop_reason: string | null;
  turns: TurnRecord[];
  transcript: TraceTurn[];
  tool_calls: string[];
  configModel: string;
  /** Cart contents after the last turn, code → quantity ({} when no cart). */
  cart: Record<string, number>;
}

/**
 * Signed-in cases (Phase 2) run as the local test shopper in eval/test-shopper.local.json
 * (git-ignored; created by eval/setup-test-shopper-checkout.ts). The token is fetched once.
 */
let shopperToken: Promise<{ token: string; uid: string }> | undefined;
function testShopper(): Promise<{ token: string; uid: string }> {
  shopperToken ??= (async () => {
    const file = new URL("./test-shopper.local.json", import.meta.url);
    if (!existsSync(file)) throw Object.assign(new Error("signed-in cases need eval/test-shopper.local.json"), { failure_class: "harness_error" });
    const s = JSON.parse(readFileSync(file, "utf8")) as { uid: string; password: string; clientId: string; clientSecret: string };
    const res = await undiciFetch(new URL("/authorizationserver/oauth/token", cfg.occBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      ...(cfg.occInsecureTls ? { dispatcher: new Agent({ connect: { rejectUnauthorized: false } }) } : {}),
      body: new URLSearchParams({ grant_type: "password", client_id: s.clientId, client_secret: s.clientSecret, username: s.uid, password: s.password }).toString(),
    });
    if (!res.ok) throw Object.assign(new Error(`test shopper sign-in failed: ${res.status}`), { failure_class: "harness_error" });
    return { token: ((await res.json()) as { access_token: string }).access_token, uid: s.uid };
  })();
  return shopperToken;
}

/** Empties the test shopper's open cart so each signed-in case starts the same way. */
async function emptyCart(req: { accessToken: string }) {
  const res = await deps.occ.get<{ carts?: { code?: string; entries?: { entryNumber?: number }[] }[] }>("/users/current/carts", { fields: "carts(code,entries(entryNumber))", savedCartsOnly: "false" }, req);
  for (const c of res.carts ?? []) {
    for (const e of [...(c.entries ?? [])].reverse()) {
      if (c.code && e.entryNumber !== undefined) await deps.occ.send("DELETE", `/users/current/carts/${encodeURIComponent(c.code)}/entries/${e.entryNumber}`, {}, undefined, req);
    }
  }
}

export async function runConversation(turns: string[], opts: { signedIn?: boolean } = {}): Promise<ConversationRun> {
  const session = sessions.getOrCreate(undefined);
  let req: { accessToken?: string } = {};
  if (opts.signedIn) {
    const shopper = await testShopper();
    req = { accessToken: shopper.token };
    session.principal = shopper.uid;
    await emptyCart({ accessToken: shopper.token });
  }
  const transcript: TraceTurn[] = [{ role: "system", content: systemPrompt(cfg) }];
  const records: TurnRecord[] = [];

  for (const user of turns) {
    const before = session.messages.length;
    let text = "";
    const notices: string[] = [];
    const emit = (e: AgentEvent) => {
      if (e.type === "text") text += e.delta;
      else if (e.type === "notice") notices.push(`${e.level}: ${e.text}`);
    };
    const t0 = Date.now();
    // API errors propagate: the runner records them in errors.jsonl, not as a score.
    const stats = await runTurn(deps, session, user, req, emit);
    const latency_s = (Date.now() - t0) / 1000;

    const added = session.messages.slice(before);
    if (added.length) transcript.push(...deps.llm.toTrace(added));
    else transcript.push({ role: "user", content: user }); // turn was rolled back (refusal / round cap)
    for (const n of notices) transcript.push({ role: "assistant", content: `[panel notice] ${n}` });
    records.push({ user, text: text.trim(), notices, latency_s, stats });
  }

  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  for (const r of records) for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += r.stats.usage[k];
  const models = [...new Set(records.flatMap((r) => r.stats.models))];
  const cart = await cartSnapshot({ occ: deps.occ, req, cart: session.cart });

  return {
    // The runner asserts the served model; report a mismatch rather than hide it.
    model: models.length === 1 ? models[0]! : models.join("+") || cfg.model,
    models,
    usage,
    stop_reason: records.at(-1)?.stats.stopReason ?? null,
    turns: records,
    transcript,
    tool_calls: records.flatMap((r) => r.stats.toolCalls),
    configModel: cfg.model,
    cart,
  };
}
