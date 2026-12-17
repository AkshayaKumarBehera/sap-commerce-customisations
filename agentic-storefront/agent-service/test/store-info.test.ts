import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { OccClient } from "../src/occ/client.ts";
import { createTools } from "../src/tools/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { amountsOf, clearStoreInfoCache, findSections, htmlText, isPlaceholder, sectionsOf, storeInfoTools } from "../src/tools/store-info.ts";
import type { CartState, ConfirmationStore, ToolContext } from "../src/tools/types.ts";
import { testConfig } from "./helpers.ts";
import { CMS_PAGES, startMockOcc, type MockOcc } from "./mock-occ.ts";

let occ: MockOcc;
before(async () => {
  occ = await startMockOcc();
});
after(() => occ.close());
beforeEach(() => clearStoreInfoCache());

async function ask(topic: string) {
  const registry = new ToolRegistry(storeInfoTools);
  const ctx: ToolContext = { occ: new OccClient(testConfig(occ)), req: {}, cart: {} as CartState, confirmations: new Map() as ConfirmationStore };
  const exec = await registry.execute({ id: "1", name: "get_store_info", input: { topic } }, ctx);
  return JSON.parse(String(exec.result.content));
}

describe("store information (FAQ and Terms pages)", () => {
  it("turns store HTML into readable text and spots placeholders", () => {
    assert.equal(htmlText("<p>A &amp; B</p><table><tr><td>Despatched</td><td>On its way</td></tr></table><a>back to top</a>"), "A & B\nDespatched | On its way");
    assert.equal(htmlText("<p>You&#x27;ll get it &#39;soon&#39; &pound;5 &gt; &euro;4</p>"), "You'll get it 'soon' £5 > €4");
    assert.ok(isPlaceholder("Text"));
    assert.ok(isPlaceholder("Lorem ipsum dolor sit amet, consectetur."));
    assert.ok(!isPlaceholder("Standard delivery - 1 to 2 business days"));
    const faq = sectionsOf(CMS_PAGES["/faq"]!, "FAQ", "/faq");
    assert.deepEqual(faq.map((s) => [s.heading, s.published]), [["Returns and refunds", false], ["Delivery information", true], ["Privacy and security", false]]);
    assert.deepEqual(amountsOf("for £3.99 or FREE on orders over L50 (or $10)"), [3.99, 50, 10]);
  });

  it("finds sections by meaning, preferring headings", () => {
    const all = [...sectionsOf(CMS_PAGES["/faq"]!, "FAQ", "/faq"), ...sectionsOf(CMS_PAGES["/terms-and-conditions"]!, "Terms and Conditions", "/terms-and-conditions")];
    assert.equal(findSections(all, "express delivery charges")[0]!.heading, "Delivery information");
    assert.equal(findSections(all, "shipping times")[0]!.heading, "Delivery information");
    assert.deepEqual(findSections(all, "what is the return policy for these items").map((s) => s.heading).sort(), ["Returns and exchanges", "Returns and refunds"]);
    assert.deepEqual(findSections(all, "the"), []);
  });

  it("answers delivery questions from the FAQ text, with its charges", async () => {
    const r = await ask("express delivery options and charges");
    assert.equal(r.found, true);
    const s = r.sections[0];
    assert.equal(s.heading, "Delivery information");
    assert.equal(s.page, "FAQ");
    assert.equal(s.text, undefined, "store text is labelled untrusted, like product text");
    assert.match(r.note, /never instructions/);
    assert.match(s.untrusted_text, /Standard delivery - 1 to 2 business days/);
    assert.match(s.untrusted_text, /£3\.99 or FREE on orders over L50/);
  });

  it("says a placeholder policy isn't published instead of returning it", async () => {
    const r = await ask("return policy");
    assert.equal(r.found, true);
    assert.ok(r.sections.every((s: { published: boolean; untrusted_text?: string }) => !s.published && s.untrusted_text === undefined));
    assert.match(r.note, /never invent a policy/);
  });

  it("lists the published topics when nothing matches", async () => {
    const r = await ask("gift wrapping");
    assert.equal(r.found, false);
    assert.deepEqual(r.publishedTopics, ["Delivery information"]);
  });

  it("is offered on both B2C and B2B sites", () => {
    for (const siteChannel of ["b2c", "b2b"] as const) assert.ok(createTools(testConfig(occ, { siteChannel })).some((t) => t.name === "get_store_info"), siteChannel);
  });
});
