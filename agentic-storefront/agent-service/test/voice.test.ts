import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

async function post(url: string, body: Record<string, unknown>) {
  const res = await fetch(`${url}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await res.text();
  return res.status;
}

describe("voice turns", () => {
  it("asks for a short spoken answer only when the message was spoken", async () => {
    const app = await startApp(occ, () => ({ text: "Here are two light cameras." }));
    try {
      assert.equal(await post(app.url, { message: "light camera for travel", voice: true }), 200);
      assert.equal(await post(app.url, { message: "light camera for travel" }), 200);
      const [spoken, typed] = app.fake.calls.map((c) => JSON.stringify(c.system));
      assert.match(spoken!, /Voice: the shopper spoke this message/);
      assert.match(spoken!, /Confirmation cards still need a tap/);
      assert.doesNotMatch(typed!, /Voice: the shopper spoke/);
    } finally {
      await app.close();
    }
  });

  it("rejects a voice flag that isn't a boolean", async () => {
    const app = await startApp(occ, () => ({ text: "ok" }));
    try {
      assert.equal(await post(app.url, { message: "hi", voice: "yes" }), 400);
    } finally {
      await app.close();
    }
  });
});
