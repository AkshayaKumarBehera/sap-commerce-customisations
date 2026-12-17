import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { RateLimiter } from "../src/agent/ratelimit.ts";
import { OccClient } from "../src/occ/client.ts";
import { b2cCustomerTools } from "../src/tools/b2c/customer.ts";
import { cartTools } from "../src/tools/cart.ts";
import { createTools } from "../src/tools/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { CartState, ToolContext } from "../src/tools/types.ts";
import { startApp, testConfig } from "./helpers.ts";
import { startMockOcc, SHOPPERS, VOUCHER, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
let client: OccClient;
before(async () => {
  occ = await startMockOcc();
  client = new OccClient(testConfig(occ));
});
after(() => occ.close());

function harness(token?: string) {
  const registry = new ToolRegistry([...cartTools, ...b2cCustomerTools]);
  const cart: CartState = {};
  const ctx: ToolContext = {
    occ: client,
    req: token ? { accessToken: token } : {},
    cart,
    sessionId: "s-b2c",
    ...(token ? { customerUid: SHOPPERS[token] } : {}),
    limits: { maxQtyPerLine: 20, maxCartValue: 5000 },
  };
  let n = 0;
  return async (name: string, input: unknown) => {
    const exec = await registry.execute({ id: `c${++n}`, name, input }, ctx);
    return { exec, error: exec.result.is_error === true, forModel: exec.result.is_error ? String(exec.result.content) : JSON.parse(String(exec.result.content)) };
  };
}

describe("B2C customer tools", () => {
  it("lists the shopper's saved coupons, and one can be applied as a voucher", async () => {
    const call = harness("shopper-a");
    const coupons = await call("list_coupons", {});
    assert.equal(coupons.forModel.coupons[0].code, VOUCHER);
    assert.equal(coupons.forModel.coupons[0].validUntil, "2027-12-31");
    await call("add_to_cart", { code: "1981415" });
    const applied = await call("apply_voucher", { code: coupons.forModel.coupons[0].code });
    assert.equal(applied.error, false, applied.forModel);
    assert.match(JSON.stringify(await call("list_coupons", {})), /SAVE10/);
    assert.match((await harness()("list_coupons", {})).forModel, /signed in/);
  });

  it("adds, lists and removes a back-in-stock alert", async () => {
    const call = harness("shopper-b");
    const watch = await call("watch_product", { productCode: "1981415" });
    assert.equal(watch.forModel.watching, true);
    assert.match(watch.forModel.note, /store notifies/);
    assert.equal(watch.exec.output?.ui?.type, "product_list");
    assert.deepEqual((await call("list_watched_products", {})).forModel.watching.map((w: { code: string }) => w.code), ["1981415"]);
    assert.equal((await call("unwatch_product", { productCode: "1981415" })).forModel.watching, false);
    assert.deepEqual((await call("list_watched_products", {})).forModel.watching, []);
    assert.equal((await harness("shopper-c")("list_watched_products", {})).forModel.watching.length, 0, "alerts are per shopper");
  });

  it("is only enabled on B2C sites", () => {
    const names = (channel: "b2c" | "b2b") => createTools(testConfig(occ, { siteChannel: channel })).map((t) => t.name);
    assert.ok(names("b2c").includes("list_coupons") && names("b2c").includes("watch_product"));
    assert.ok(!names("b2b").includes("list_coupons") && !names("b2b").includes("watch_product"));
    assert.ok(names("b2b").includes("add_to_cart"), "shared tools stay on B2B");
  });
});

describe("rate limiting", () => {
  it("allows the limit per key per window, then refuses until the window moves on", () => {
    const rl = new RateLimiter(3, 1000);
    assert.deepEqual([1, 2, 3, 4].map(() => rl.allow("a", 0)), [true, true, true, false]);
    assert.equal(rl.allow("b", 0), true, "keys are independent");
    assert.equal(rl.allow("a", 999), false);
    assert.equal(rl.allow("a", 1001), true);
    assert.equal(new RateLimiter(0).allow("x"), true, "0 turns it off");
  });

  it("answers 429 once a shopper is over the per-minute limit", async () => {
    const app = await startApp(occ, () => ({ text: "Hi" }), { rateLimitPerMinute: 2 });
    try {
      const send = () =>
        fetch(`${app.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer shopper-d" }, body: JSON.stringify({ message: "hello" }) }).then(async (r) => {
          await r.text();
          return r.status;
        });
      assert.deepEqual([await send(), await send(), await send()], [200, 200, 429]);
    } finally {
      await app.close();
    }
  });
});
