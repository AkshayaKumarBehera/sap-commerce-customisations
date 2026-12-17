import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isLoopbackHost, loadConfig } from "../src/config.ts";
import { startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

/** Run loadConfig with these env vars set, then put the environment back. */
function configWith(vars: Record<string, string>) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return loadConfig();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const AUTH = { user: "commerce", password: "hook-secret" };
const basic = `Basic ${Buffer.from(`${AUTH.user}:${AUTH.password}`).toString("base64")}`;
const remote = { "x-forwarded-for": "203.0.113.9" };

describe("deployment defaults", () => {
  it("listens on this machine only and lets only the storefront call it from a browser", () => {
    const cfg = configWith({ STOREFRONT_URL: "http://localhost:4300", ALLOWED_ORIGINS: "" });
    assert.equal(cfg.host, "127.0.0.1");
    assert.deepEqual(cfg.allowedOrigins, ["http://localhost:4300"]);
    assert.equal(cfg.trustProxy, false);
  });

  it("only skips certificate checks for a Commerce on this machine", () => {
    assert.equal(configWith({ OCC_INSECURE_TLS: "true", OCC_BASE_URL: "https://localhost:9002/occ/v2" }).occInsecureTls, true);
    assert.throws(() => configWith({ OCC_INSECURE_TLS: "true", OCC_BASE_URL: "https://commerce.example.com/occ/v2" }), /OCC_CA_FILE/);
    assert.equal(configWith({ OCC_CA_FILE: "certs/commerce-ca.pem" }).occCaFile, "certs/commerce-ca.pem");
  });

  it("needs both halves of the HTTPS key pair", () => {
    assert.throws(() => configWith({ TLS_CERT_FILE: "cert.pem" }), /TLS_KEY_FILE/);
  });

  it("knows loopback hosts", () => {
    for (const h of ["localhost", "127.0.0.1", "127.8.0.1", "::1", "[::1]", "agent.localhost"]) assert.ok(isLoopbackHost(h), h);
    for (const h of ["0.0.0.0", "192.168.1.5", "commerce.example.com", "localhost.example.com"]) assert.ok(!isLoopbackHost(h), h);
  });
});

describe("webhooks", () => {
  const send = (url: string, headers: Record<string, string> = {}) =>
    fetch(`${url}/api/events/cart`, { method: "POST", headers: { "content-type": "application/json", authorization: basic, ...headers }, body: "{}" });

  it("accept Commerce on this machine, or HTTPS through a trusted proxy; refuse plain HTTP from elsewhere", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }), { webhookAuth: AUTH, trustProxy: true });
    try {
      assert.equal((await send(app.url)).status, 202, "Commerce on this machine");
      const plain = await send(app.url, remote);
      assert.equal(plain.status, 403, "plain HTTP from another machine");
      assert.match(((await plain.json()) as { error: string }).error, /HTTPS/);
      assert.equal((await send(app.url, { ...remote, "x-forwarded-proto": "https" })).status, 202, "HTTPS ended at the proxy");
    } finally {
      await app.close();
    }
  });

  it("don't believe X-Forwarded-Proto unless the proxy is trusted", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }), { webhookAuth: AUTH });
    try {
      assert.equal((await send(app.url, { ...remote, "x-forwarded-proto": "https" })).status, 403);
    } finally {
      await app.close();
    }
  });
});

describe("/healthz", () => {
  it("tells other machines only up or down; the model and site need this machine or the health token", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }), { healthToken: "health-secret" });
    try {
      const local = (await (await fetch(`${app.url}/healthz`)).json()) as Record<string, unknown>;
      assert.equal(local.model, "claude-opus-5-5");
      assert.equal(local.site, "electronics-spa");

      const outside = (await (await fetch(`${app.url}/healthz`, { headers: remote })).json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(outside).sort(), ["commerce", "llm", "ok", "route"]);

      const wrong = (await (await fetch(`${app.url}/healthz`, { headers: { ...remote, authorization: "Bearer nope" } })).json()) as Record<string, unknown>;
      assert.equal(wrong.model, undefined);
      const withToken = (await (await fetch(`${app.url}/healthz`, { headers: { ...remote, authorization: "Bearer health-secret" } })).json()) as Record<string, unknown>;
      assert.equal(withToken.model, "claude-opus-5-5");
    } finally {
      await app.close();
    }
  });
});

describe("guest rate limits behind a proxy", () => {
  const ask = (url: string, ip: string) =>
    fetch(`${url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ message: "hi" }) }).then(async (r) => {
      await r.text();
      return r.status;
    });

  it("count each guest separately when the proxy is trusted", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }), { rateLimitPerMinute: 1, trustProxy: true });
    try {
      assert.equal(await ask(app.url, "198.51.100.1"), 200);
      assert.equal(await ask(app.url, "198.51.100.1"), 429, "the same guest again");
      assert.equal(await ask(app.url, "198.51.100.2"), 200, "another guest behind the same proxy");
    } finally {
      await app.close();
    }
  });

  it("ignore X-Forwarded-For when nothing trusted sits in front (it could be spoofed)", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }), { rateLimitPerMinute: 1 });
    try {
      assert.equal(await ask(app.url, "198.51.100.1"), 200);
      assert.equal(await ask(app.url, "198.51.100.2"), 429, "a made-up address doesn't reset the limit");
    } finally {
      await app.close();
    }
  });
});
