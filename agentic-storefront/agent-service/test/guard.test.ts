import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractAmounts, unmatchedAmounts } from "../src/agent/guard.ts";

describe("price guard", () => {
  it("extracts US and EU style amounts", () => {
    assert.deepEqual(extractAmounts("Kit is $574.88, the A480 is $99.85 and $1,299.00 is too much"), [574.88, 99.85, 1299]);
    assert.deepEqual(extractAmounts("Im Angebot für 1.299,00 € oder EUR 45"), [1299, 45]);
    assert.deepEqual(extractAmounts("12.2 MP and 475 g"), []);
  });

  it("flags only amounts not seen in tool results or shopper input", () => {
    assert.deepEqual(unmatchedAmounts("It costs $574.88, under your $600 budget", [574.88, 600]), []);
    assert.deepEqual(unmatchedAmounts("It costs $499.00", [574.88]), [499]);
    assert.deepEqual(unmatchedAmounts("worth the extra $48.46", [159.34, 110.88]), []);
  });
});
