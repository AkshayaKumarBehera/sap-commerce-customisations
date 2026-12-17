// Offline demo: mock OCC + scripted model, so the panel can be clicked through
// without SAP Commerce or Anthropic credentials. `npm run dev:mock`, then open
// http://localhost:8787. Replies are canned; this is for UI work, not evals.
import type Anthropic from "@anthropic-ai/sdk";
import { lastToolResults, type ScriptStep } from "./fake-anthropic.ts";
import { startApp } from "./helpers.ts";
import { startMockOcc } from "./mock-occ.ts";

function lastUserText(messages: Anthropic.Beta.Messages.BetaMessageParam[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && typeof m.content === "string") return m.content.toLowerCase();
  }
  return "";
}

const occ = await startMockOcc(9010);
const app = await startApp(
  occ,
  (params): ScriptStep => {
    const q = lastUserText(params.messages);
    const afterTools = lastToolResults(params).length > 0;
    if (afterTools) {
      if (q.includes("compare")) return { text: "The **EOS 450D** is the more capable camera; the **PowerShot A480** is far lighter and cheaper. For travel, I'd pick the A480 unless you want interchangeable lenses." };
      if (q.includes("store") || q.includes("tokyo")) return { text: "Tokyo Shinbashi has it in stock for pickup. Tokyo Ginza is down to its last unit." };
      return { text: "Here's what I found. The **PowerShot A480** (1934793) is the lightest option, but stock is low. Want me to compare it with the EOS 450D?" };
    }
    if (q.includes("compare")) return { tools: [{ name: "compare_products", input: { codes: ["1382080", "1934793"] } }] };
    if (q.includes("store") || q.includes("tokyo")) return { tools: [{ name: "check_store_stock", input: { code: "1382080", location: "Tokyo" } }] };
    return { tools: [{ name: "search_products", input: { text: "camera" } }] };
  },
  {},
  8787,
);
console.log(`offline demo on ${app.url}  (mock OCC on ${occ.origin})`);
