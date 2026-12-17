import type Anthropic from "@anthropic-ai/sdk";

type Effort = NonNullable<Anthropic.Beta.Messages.BetaOutputConfig["effort"]>;
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

const PROVIDERS = ["anthropic", "openai", "openai-compatible"] as const;
type Provider = (typeof PROVIDERS)[number];

function parseProvider(name: string, value: string): Provider {
  if (!PROVIDERS.includes(value as Provider)) throw new Error(`${name} must be one of ${PROVIDERS.join(", ")}`);
  return value as Provider;
}

function modelFor(provider: Provider): string {
  if (provider === "anthropic") return env("ANTHROPIC_MODEL", "claude-opus-5-5");
  const model = env("OPENAI_MODEL", "");
  if (!model) throw new Error(`LLM_PROVIDER=${provider} requires OPENAI_MODEL`);
  return model;
}

export interface Config {
  port: number;
  /** Address to listen on (HOST). Default 127.0.0.1: only this machine; put a proxy in front to expose it. */
  host?: string;
  /** HTTPS for this service (TLS_CERT_FILE + TLS_KEY_FILE, PEM); unset = plain HTTP. */
  tls?: { certFile: string; keyFile: string };
  /**
   * Behind a reverse proxy (AGENT_TRUST_PROXY=true): take the client address from X-Forwarded-For and
   * the scheme from X-Forwarded-Proto. Leave off when nothing sits in front, or clients could spoof them.
   */
  trustProxy?: boolean;
  /** Bearer token for the detailed /healthz (model, provider, site); local requests get the details without it. */
  healthToken?: string;
  /** Extra CA (PEM) to trust for Commerce's certificate (OCC_CA_FILE), instead of turning checks off. */
  occCaFile?: string;
  /** OCC v2 root, e.g. https://localhost:9002/occ/v2 */
  occBaseUrl: string;
  /** Origin that serves /medias/... (OCC returns relative image URLs). */
  occMediaBase: string;
  baseSite: string;
  /** "b2c" or "b2b": which channel-specific tools the site gets (shared tools are always on). */
  siteChannel: "b2c" | "b2b";
  /** Max /api/chat + /api/confirm requests per shopper (or guest address) per minute; 0 = off. */
  rateLimitPerMinute: number;
  lang: string;
  curr: string;
  /** Accept self-signed certs from a local Commerce (dev only; refused for a Commerce that isn't on this machine). */
  occInsecureTls: boolean;
  occTimeoutMs: number;
  /** Model API behind the agent. */
  provider: Provider;
  /** Model for the active provider. */
  model: string;
  effort: Effort;
  /** Eval judge; defaults to the agent's provider and model. */
  judge: { provider: Provider; model: string };
  /** OpenAI reasoning effort; undefined for models without reasoning. */
  openaiReasoningEffort?: Effort;
  /** Server-side refusal fallbacks (Claude API only). */
  fallbacks: boolean;
  maxToolRoundsPerTurn: number;
  sessionTtlMs: number;
  /** Comma-separated origins allowed to call /api/chat; "*" for local dev. */
  allowedOrigins: string[];
  /** Chroma server for semantic_search; undefined leaves the tool out. */
  chromaUrl?: string;
  /** Chroma collection holding this site's catalog index. */
  chromaCollection: string;
  /** After a failed model call, answer without the model for this long before trying it again. */
  llmCooldownMs: number;
  /** Composable Storefront origin; /product/<code> on this service redirects there. */
  storefrontUrl: string;
  /** Cart limits for the agent's write tools (design §5 quantity/value caps). */
  maxQtyPerLine: number;
  maxCartValue: number;
  /** JSONL file for the write-tool audit trail; undefined turns it off. */
  auditLog?: string;
  /** This service's public origin (MCP OAuth issuer and redirect URIs), e.g. http://localhost:8787. */
  publicBaseUrl: string;
  /** /mcp requests per minute per sign-in (one user with one assistant) and per assistant app; 0 = off. */
  mcpRateLimitPerMinute: number;
  mcpClientRateLimitPerMinute: number;
  /** Basic credential Commerce's webhooks use for POST /api/events/*; unset = no events endpoint. */
  webhookAuth?: { user: string; password: string };
  /** Hours a signed-in user's cart may sit untouched (with items) before an idle-cart reminder. */
  idleCartHours: number;
  /** Encrypted file for the proactive inbox; unset = memory only. */
  inboxStore?: { path: string; key: string };
  /** Encrypted file for MCP sign-ins (AGENT_MCP_STORE_KEY + path); unset = memory only. */
  mcpStore?: { path: string; key: string };
  /** The agent_mcp Commerce OAuth client for the MCP OAuth front; unset = no /mcp endpoint. */
  mcpClient?: { id: string; secret: string };
  /** Trusted OAuth client (ROLE_TRUSTED_CLIENT) for writing AgentActionAudit rows via POST /agent/audit; unset = file audit only. */
  auditClient?: { id: string; secret: string };
}

function parseChannel(v: string): "b2c" | "b2b" {
  const c = v.toLowerCase();
  if (c !== "b2c" && c !== "b2b") throw new Error(`SITE_CHANNEL must be b2c or b2b, got ${v}`);
  return c;
}

/** localhost, 127.x and ::1. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function loadConfig(): Config {
  const occBaseUrl = env("OCC_BASE_URL", "https://localhost:9002/occ/v2").replace(/\/$/, "");
  const occInsecureTls = env("OCC_INSECURE_TLS", "false") === "true";
  if (occInsecureTls && !isLoopbackHost(new URL(occBaseUrl).hostname)) {
    throw new Error("OCC_INSECURE_TLS=true is only allowed for a Commerce on this machine; trust its certificate with OCC_CA_FILE instead.");
  }
  const tlsCert = env("TLS_CERT_FILE", "");
  const tlsKey = env("TLS_KEY_FILE", "");
  if (Boolean(tlsCert) !== Boolean(tlsKey)) throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither.");
  const storefrontUrl = env("STOREFRONT_URL", "http://localhost:4200").replace(/\/$/, "");
  const effort = env("AGENT_EFFORT", "medium") as Effort;
  if (!EFFORTS.includes(effort)) throw new Error(`AGENT_EFFORT must be one of ${EFFORTS.join(", ")}`);
  const provider = parseProvider("LLM_PROVIDER", env("LLM_PROVIDER", "anthropic"));
  const model = modelFor(provider);
  const judgeProvider = parseProvider("JUDGE_PROVIDER", env("JUDGE_PROVIDER", provider));
  const judgeModel = env("JUDGE_MODEL", judgeProvider === provider ? model : modelFor(judgeProvider));
  const openaiEffort = env("OPENAI_REASONING_EFFORT", "") as Effort | "";
  if (openaiEffort && !EFFORTS.includes(openaiEffort)) throw new Error(`OPENAI_REASONING_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return {
    port: Number(env("PORT", "8787")),
    host: env("HOST", "127.0.0.1"),
    ...(tlsCert ? { tls: { certFile: tlsCert, keyFile: tlsKey } } : {}),
    trustProxy: env("AGENT_TRUST_PROXY", "false") === "true",
    ...(env("AGENT_HEALTH_TOKEN", "") ? { healthToken: env("AGENT_HEALTH_TOKEN", "") } : {}),
    ...(env("OCC_CA_FILE", "") ? { occCaFile: env("OCC_CA_FILE", "") } : {}),
    occBaseUrl,
    occMediaBase: env("OCC_MEDIA_BASE", new URL(occBaseUrl).origin),
    baseSite: env("OCC_BASE_SITE", "electronics-spa"),
    siteChannel: parseChannel(env("SITE_CHANNEL", "b2c")),
    rateLimitPerMinute: Number(env("AGENT_RATE_LIMIT_PER_MIN", "20")),
    lang: env("OCC_LANG", "en"),
    curr: env("OCC_CURR", "USD"),
    occInsecureTls,
    occTimeoutMs: Number(env("OCC_TIMEOUT_MS", "10000")),
    provider,
    model,
    judge: { provider: judgeProvider, model: judgeModel },
    effort,
    ...(openaiEffort ? { openaiReasoningEffort: openaiEffort } : {}),
    fallbacks: env("AGENT_FALLBACKS", "true") === "true",
    maxToolRoundsPerTurn: Number(env("AGENT_MAX_TOOL_ROUNDS", "8")),
    sessionTtlMs: Number(env("AGENT_SESSION_TTL_MS", String(30 * 60_000))),
    // Default: only the storefront may call the chat API from a browser ("*" must be set explicitly).
    allowedOrigins: env("ALLOWED_ORIGINS", storefrontUrl).split(",").map((s) => s.trim()),
    ...(env("CHROMA_URL", "") ? { chromaUrl: env("CHROMA_URL", "") } : {}),
    chromaCollection: env("CHROMA_COLLECTION", `${env("OCC_BASE_SITE", "electronics-spa")}-catalog`),
    llmCooldownMs: Number(env("LLM_COOLDOWN_MS", "60000")),
    storefrontUrl,
    maxQtyPerLine: Number(env("AGENT_MAX_QTY_PER_LINE", "20")),
    maxCartValue: Number(env("AGENT_MAX_CART_VALUE", "5000")),
    ...(env("AGENT_AUDIT_LOG", "audit/agent-actions.jsonl") !== "off" ? { auditLog: env("AGENT_AUDIT_LOG", "audit/agent-actions.jsonl") } : {}),
    mcpRateLimitPerMinute: Number(env("AGENT_MCP_RATE_LIMIT_PER_MIN", "60")),
    mcpClientRateLimitPerMinute: Number(env("AGENT_MCP_CLIENT_RATE_LIMIT_PER_MIN", "600")),
    publicBaseUrl: env("PUBLIC_BASE_URL", `http://localhost:${env("PORT", "8787")}`).replace(/\/$/, ""),
    ...(env("AGENT_WEBHOOK_USER", "") && env("AGENT_WEBHOOK_PASSWORD", "")
      ? { webhookAuth: { user: env("AGENT_WEBHOOK_USER", ""), password: env("AGENT_WEBHOOK_PASSWORD", "") } }
      : {}),
    idleCartHours: Number(env("AGENT_IDLE_CART_HOURS", "24")),
    ...(env("AGENT_MCP_STORE_KEY", "")
      ? { inboxStore: { key: env("AGENT_MCP_STORE_KEY", ""), path: env("AGENT_INBOX_STORE_PATH", `data/inbox-${env("PORT", "8787")}.enc`) } }
      : {}),
    ...(env("AGENT_MCP_STORE_KEY", "")
      ? { mcpStore: { key: env("AGENT_MCP_STORE_KEY", ""), path: env("AGENT_MCP_STORE_PATH", `data/mcp-signins-${env("PORT", "8787")}.enc`) } }
      : {}),
    ...(env("AGENT_MCP_CLIENT_ID", "") && env("AGENT_MCP_CLIENT_SECRET", "")
      ? { mcpClient: { id: env("AGENT_MCP_CLIENT_ID", ""), secret: env("AGENT_MCP_CLIENT_SECRET", "") } }
      : {}),
    ...(env("AGENT_OCC_CLIENT_ID", "") && env("AGENT_OCC_CLIENT_SECRET", "")
      ? { auditClient: { id: env("AGENT_OCC_CLIENT_ID", ""), secret: env("AGENT_OCC_CLIENT_SECRET", "") } }
      : {}),
  };
}
