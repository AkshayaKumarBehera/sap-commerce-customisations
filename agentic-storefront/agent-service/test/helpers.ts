import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { AnthropicProvider } from "../src/llm/anthropic.ts";
import { OccClient } from "../src/occ/client.ts";
import { catalogTools } from "../src/tools/catalog.ts";
import type { AgentTool, AuditEntry } from "../src/tools/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { fakeAnthropic, type Script } from "./fake-anthropic.ts";
import type { MockOcc } from "./mock-occ.ts";

export function testConfig(occ: MockOcc, overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    occBaseUrl: occ.baseUrl,
    occMediaBase: occ.origin,
    baseSite: "electronics-spa",
    siteChannel: "b2c",
    rateLimitPerMinute: 0,
    publicBaseUrl: "http://localhost:8787",
    mcpRateLimitPerMinute: 0,
    idleCartHours: 24,
    mcpClientRateLimitPerMinute: 0,
    lang: "en",
    curr: "USD",
    occInsecureTls: false,
    occTimeoutMs: 5000,
    provider: "anthropic",
    model: "claude-opus-5-5",
    judge: { provider: "anthropic", model: "claude-opus-5-5" },
    effort: "medium",
    fallbacks: true,
    maxToolRoundsPerTurn: 8,
    sessionTtlMs: 60_000,
    allowedOrigins: ["*"],
    chromaCollection: "test-catalog",
    llmCooldownMs: 60_000,
    storefrontUrl: "http://shop.test",
    maxQtyPerLine: 20,
    maxCartValue: 5000,
    ...overrides,
  };
}

export async function startApp(
  occ: MockOcc,
  script: Script,
  overrides: Partial<Config> = {},
  port = 0,
  tools: AgentTool[] = catalogTools,
  audit?: (e: AuditEntry) => void,
) {
  const cfg = testConfig(occ, overrides);
  const fake = fakeAnthropic(script);
  const server = createApp({ cfg, llm: new AnthropicProvider(cfg, fake.client), occ: new OccClient(cfg), tools: new ToolRegistry(tools, audit) });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    fake,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** POST /api/chat and collect the SSE events. */
export async function chat(url: string, message: string, sessionId?: string, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${url}/api/chat`, { method: "POST", headers, body: JSON.stringify({ message, sessionId }) });
  const body = await res.text();
  const events = body
    .split("\n\n")
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice(6)) as { type: string; [k: string]: unknown });
  return { status: res.status, events };
}
