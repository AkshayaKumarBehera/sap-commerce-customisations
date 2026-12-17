import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { Agent, fetch as undiciFetch } from "undici";
import type { Config } from "../config.ts";

export class OccError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`OCC ${status} for ${path}`);
  }
}

/** Commerce couldn't be reached at all (down, restarting, wrong host), as opposed to an HTTP error. */
export class OccUnavailableError extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
  ) {
    super(`OCC unreachable (${code}) for ${path}`);
  }
}

export interface OccRequestContext {
  /** Shopper's OCC bearer token, forwarded from the storefront. Absent = anonymous. */
  accessToken?: string;
}

/**
 * Thin OCC v2 client scoped to one base site. Every call carries
 * lang/curr so prices and labels match what the storefront shows.
 */
export class OccClient {
  private readonly dispatcher?: Agent;
  /** When a call last got an answer from Commerce / last found it unreachable or failing (5xx). Read by the health monitor. */
  lastOkAt = 0;
  lastDownAt = 0;

  constructor(private readonly cfg: Config) {
    if (cfg.occInsecureTls) {
      // Dev only: config refuses this unless Commerce is on this machine.
      this.dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    } else if (cfg.occCaFile) {
      // Certificates are still checked: against the system CAs plus this one (e.g. a company or local CA).
      this.dispatcher = new Agent({ connect: { ca: [...rootCertificates, readFileSync(cfg.occCaFile, "utf8")] } });
    }
  }

  get baseSite(): string {
    return this.cfg.baseSite;
  }

  get currency(): string {
    return this.cfg.curr;
  }

  async get<T>(path: string, params: Record<string, string | number | undefined>, ctx: OccRequestContext): Promise<T> {
    return this.send<T>("GET", path, params, undefined, ctx);
  }

  /** Any OCC call. Writes send a JSON body; DELETE and some POSTs answer with no body (returns undefined). */
  async send<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    params: Record<string, string | number | undefined>,
    body: unknown,
    ctx: OccRequestContext,
  ): Promise<T> {
    const url = new URL(`${this.cfg.occBaseUrl}/${this.cfg.baseSite}${path}`);
    url.searchParams.set("lang", this.cfg.lang);
    url.searchParams.set("curr", this.cfg.curr);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (ctx.accessToken) headers.authorization = `Bearer ${ctx.accessToken}`;
    if (body !== undefined) headers["content-type"] = "application/json";

    const res = await undiciFetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(this.cfg.occTimeoutMs),
    }).catch((err: unknown) => {
      // Timeouts keep their own error; anything else here is a connection failure.
      if (err instanceof Error && err.name === "TimeoutError") throw err;
      const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
      this.lastDownAt = Date.now();
      throw new OccUnavailableError(path, cause?.code ?? (err instanceof Error ? err.message : String(err)));
    });
    if (res.status >= 500) this.lastDownAt = Date.now();
    else this.lastOkAt = Date.now();
    if (!res.ok) throw new OccError(res.status, path, (await res.text()).slice(0, 500));
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /**
   * A client-credentials token from the Commerce authorization server (same
   * host as OCC), for calls the service makes as itself, such as the audit.
   */
  async clientToken(clientId: string, clientSecret: string): Promise<{ token: string; expiresAt: number }> {
    const url = new URL("/authorizationserver/oauth/token", this.cfg.occBaseUrl);
    const res = await undiciFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }).toString(),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(this.cfg.occTimeoutMs),
    });
    if (!res.ok) throw new OccError(res.status, "/authorizationserver/oauth/token", (await res.text()).slice(0, 200));
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    return { token: body.access_token, expiresAt: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 60) * 1000 };
  }

  /**
   * Any grant at the Commerce token endpoint (authorization_code, refresh_token) for the MCP OAuth
   * front. Errors carry the status only: token responses must never be logged.
   */
  async oauthToken(form: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expires_in?: number; scope?: string }> {
    const url = new URL("/authorizationserver/oauth/token", this.cfg.occBaseUrl);
    const res = await undiciFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(this.cfg.occTimeoutMs),
    });
    if (!res.ok) {
      const body = await res.text();
      const error = /"error"\s*:\s*"([\w-]+)"/.exec(body)?.[1] ?? "error";
      throw new OccError(res.status, "/authorizationserver/oauth/token", error);
    }
    return (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
  }

  /** Revokes a Commerce token (POST /authorizationserver/oauth/revoke, authorised by the token itself, as Spartacus does at logout). */
  async revokeToken(token: string): Promise<void> {
    const url = new URL("/authorizationserver/oauth/revoke", this.cfg.occBaseUrl);
    const res = await undiciFetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Bearer ${token}` },
      body: new URLSearchParams({ token }).toString(),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(this.cfg.occTimeoutMs),
    });
    if (!res.ok && res.status !== 401) throw new OccError(res.status, "/authorizationserver/oauth/revoke", "revoke failed");
  }

  /** OCC returns media as site-relative paths; make them loadable from the panel. */
  mediaUrl(url: string | undefined): string | undefined {
    if (!url) return undefined;
    return /^https?:\/\//.test(url) ? url : `${this.cfg.occMediaBase}${url}`;
  }
}
