import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OccClient } from "../occ/client.ts";
import type { AuditEntry } from "./types.ts";

const SERVICE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Append-only JSONL audit of write-tier tool calls (design §5). Kept as the
 * local trail next to the AgentActionAudit rows in Commerce (occAudit). A
 * failed write is logged and never fails the shopper's turn.
 */
export function fileAudit(file: string): (entry: AuditEntry) => void {
  const target = path.resolve(SERVICE_ROOT, file);
  mkdirSync(path.dirname(target), { recursive: true });
  return (entry) => {
    try {
      appendFileSync(target, `${JSON.stringify(entry)}\n`);
    } catch (err) {
      console.error("[audit] write failed", err);
    }
  };
}

/**
 * Writes each entry as an AgentActionAudit row through POST /agent/audit
 * (agenticcommerceocc), as a trusted OAuth client. Fire-and-forget: a failure
 * is logged and never fails or slows the shopper's turn.
 */
export function occAudit(occ: OccClient, clientId: string, clientSecret: string): (entry: AuditEntry) => void {
  let token: Promise<{ token: string; expiresAt: number }> | undefined;
  const getToken = async () => {
    const t = token ? await token.catch(() => undefined) : undefined;
    if (t && t.expiresAt > Date.now()) return t.token;
    token = occ.clientToken(clientId, clientSecret);
    return (await token).token;
  };
  return (entry) => {
    void (async () => {
      const body = {
        sessionId: entry.sessionId ?? "unknown",
        customerUid: entry.customerUid,
        channel: "STOREFRONT",
        clientId,
        tool: entry.tool,
        tier: entry.tier.toUpperCase(),
        targetCode: entry.cartId,
        outcome: entry.outcome,
        input: JSON.stringify(entry.input).slice(0, 4000),
        detail: entry.detail,
      };
      try {
        await occ.send("POST", "/agent/audit", {}, body, { accessToken: await getToken() });
      } catch (err) {
        token = undefined;
        console.error(`[audit] AgentActionAudit write failed for ${entry.tool}:`, err instanceof Error ? err.message : err);
      }
    })();
  };
}

/** Sends each entry to every sink. */
export function auditSinks(...sinks: (((entry: AuditEntry) => void) | undefined)[]): ((entry: AuditEntry) => void) | undefined {
  const live = sinks.filter((s): s is (entry: AuditEntry) => void => Boolean(s));
  return live.length ? (entry) => live.forEach((s) => s(entry)) : undefined;
}
