import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chat, startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

describe("chat sessions", () => {
  it("won't continue a signed-in conversation when the sign-in can't be verified (Commerce down)", async () => {
    const app = await startApp(occ, () => ({ text: "Here is what we talked about." }));
    try {
      const first = await chat(app.url, "show me cameras", undefined, "shopper-a");
      const sessionId = first.events.find((e) => e.type === "session")!.sessionId as string;

      occ.failWhoAmI = true; // Commerce can't say who a token belongs to
      const someoneElse = await chat(app.url, "what did I ask before?", sessionId, "not-the-shoppers-token");
      assert.equal(someoneElse.status, 503, "an unverified request doesn't get the shopper's conversation");
      assert.equal(someoneElse.events.length, 0);

      occ.failWhoAmI = false;
      const back = await chat(app.url, "and lenses?", sessionId, "shopper-a");
      assert.equal(back.status, 200);
      assert.equal(back.events.find((e) => e.type === "session")!.sessionId, sessionId, "the shopper continues once Commerce answers");
      const guest = await chat(app.url, "hi", sessionId);
      assert.notEqual(guest.events.find((e) => e.type === "session")!.sessionId, sessionId, "a guest never continues a signed-in conversation");
    } finally {
      occ.failWhoAmI = false;
      await app.close();
    }
  });
});
