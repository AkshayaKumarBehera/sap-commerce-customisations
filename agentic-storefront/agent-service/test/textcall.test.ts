import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { textCallState } from "../src/agent/loop.ts";
import { chat, startApp } from "./helpers.ts";
import { startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());

const TEXT_CALL = "<tool_call>\n<function=semantic_search>\n<parameter=query>\ndrone\n</parameter>\n</function>\n</tool_call>\n";

describe("text-written tool calls", () => {
  it("classifies round text", () => {
    assert.equal(textCallState(""), "maybe");
    assert.equal(textCallState("  <tool"), "maybe");
    assert.equal(textCallState("<func"), "maybe");
    assert.equal(textCallState(TEXT_CALL), "call");
    assert.equal(textCallState("<function=search_products>"), "call");
    assert.equal(textCallState("The store doesn't sell drones."), "no");
    assert.equal(textCallState("<b>bold</b>"), "no");
  });

  it("never shows the markup, and asks again with a note", async () => {
    const app = await startApp(occ, (_params, call) =>
      call === 0 ? { text: TEXT_CALL } : { text: "The store doesn't appear to sell drones." },
    );
    try {
      const { events } = await chat(app.url, "do you sell drones?");
      const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      assert.equal(text, "The store doesn't appear to sell drones.");
      assert.equal(app.fake.calls.length, 2);
      assert.match(JSON.stringify(app.fake.calls[1]!.system), /wrote a tool call as plain text/);
      assert.doesNotMatch(JSON.stringify(app.fake.calls[0]!.system), /wrote a tool call as plain text/);
      // The dropped round isn't in history.
      assert.doesNotMatch(JSON.stringify(app.fake.calls[1]!.messages), /tool_call/);
    } finally {
      await app.close();
    }
  });

  it("streams ordinary prose that starts like markup", async () => {
    const app = await startApp(occ, () => ({ text: "<b>EOS</b> is great." }));
    try {
      const { events } = await chat(app.url, "hi");
      const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      assert.equal(text, "<b>EOS</b> is great.");
      assert.equal(app.fake.calls.length, 1);
    } finally {
      await app.close();
    }
  });

  it("stops at the round cap if the model keeps doing it", async () => {
    const app = await startApp(occ, () => ({ text: TEXT_CALL }), { maxToolRoundsPerTurn: 3 });
    try {
      const { events } = await chat(app.url, "drones?");
      assert.equal(events.filter((e) => e.type === "text").length, 0);
      assert.ok(events.some((e) => e.type === "notice" && /too many steps/.test(String(e.text))));
      assert.equal(app.fake.calls.length, 3);
    } finally {
      await app.close();
    }
  });
});
