import type { Config } from "../config.ts";
import type { LlmProvider, LlmUsage } from "../llm/types.ts";
import type { OccClient, OccRequestContext } from "../occ/client.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { UiBlock } from "../tools/types.ts";
import { extractAmounts, unmatchedAmounts } from "./guard.ts";
import { systemPrompt } from "./prompt.ts";
import type { Session } from "./session.ts";

/** Server-sent events the chat panel consumes. */
export type AgentEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "start" | "done" | "error" }
  | { type: "ui"; block: UiBlock }
  /** The cart changed: the storefront reloads it (mini-cart sync) and the panel keeps the cart id. */
  | { type: "cart_changed"; userId: string; cartId: string; totalUnits: number }
  | { type: "notice"; level: "info" | "warn"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

export interface AgentDeps {
  cfg: Config;
  llm: LlmProvider;
  occ: OccClient;
  tools: ToolRegistry;
  /** Proactive inbox hook: back-in-stock alerts set through the assistant (Phase 5b). */
  onWatch?: (uid: string, productCode: string, on: boolean) => void;
}

/** Per-turn accounting, used by the eval runner and available for logging. */
export interface TurnStats {
  /** Models that served this turn's requests, as reported by the API. */
  models: string[];
  usage: LlmUsage;
  apiCalls: number;
  toolCalls: string[];
  stopReason: string | null;
  /** How the turn ended: answered, refused, tool-round cap. Errors throw instead. */
  outcome: "answered" | "refused" | "round_cap";
  unmatchedAmounts: number[];
}

/** The model API call itself failed (quota, credits, auth, outage), as opposed to a bug in the turn. */
export class LlmCallError extends Error {
  constructor(readonly cause: unknown) {
    super(`model call failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/**
 * Some models (Nemotron via NVIDIA) occasionally write a tool call as plain
 * text in their native format instead of a structured call. That markup must
 * never reach the shopper: hold back round text that could be the start of
 * one, and if it is one, drop the round and ask again.
 */
const TEXT_CALL_MARKERS = ["<tool_call>", "<function="];
const TEXT_CALL_NOTE =
  "Your previous reply wrote a tool call as plain text, which the shopper would see and which doesn't run. Call tools only through the tool-calling interface, or answer the shopper in plain words.";

/** "call": the text is a text-written tool call; "maybe": could still become one; "no": ordinary prose. */
export function textCallState(text: string): "call" | "maybe" | "no" {
  const t = text.trimStart();
  if (TEXT_CALL_MARKERS.some((m) => t.startsWith(m))) return "call";
  if (t === "" || TEXT_CALL_MARKERS.some((m) => m.startsWith(t))) return "maybe";
  return "no";
}

const FINAL_ROUND_NOTE =
  "This is the last step for this question: no more tool calls are possible. Answer the shopper now using only the tool results above, and say briefly if something couldn't be checked.";

/**
 * Voice turns (the panel's speech mode): the reply is read aloud while the cards show the details,
 * so a short answer is both faster to generate and easier to listen to.
 */
export const VOICE_NOTE =
  "Voice: the shopper spoke this message and will hear your reply read aloud, while the cards on screen show the products, prices and details. " +
  "Answer in one or two short spoken sentences (about 40 words at most): no lists, tables, headings or markdown, and don't repeat what the cards show. " +
  "Ask at most one question. Keep it quick: for a product request, make one semantic_search (its prices and stock are live) and answer from it; " +
  "don't follow it with search_products or get_product_details unless the shopper names an exact product or asks to narrow or for details. " +
  "Confirmation cards still need a tap: say so instead of offering to confirm by voice.";

export async function runTurn(
  deps: AgentDeps,
  session: Session,
  userText: string,
  req: OccRequestContext,
  emit: (e: AgentEvent) => void,
  opts: { voice?: boolean } = {},
): Promise<TurnStats> {
  const { cfg, llm, occ, tools } = deps;
  // Roll back to here if the turn fails, so history stays a valid prefix.
  const checkpoint = session.messages.length;
  for (const n of extractAmounts(userText)) session.knownAmounts.add(n);
  // Events since the last reply (an order confirmed on a card) come first, so
  // the model knows them; they're restored if this turn fails.
  const notes = session.notes.splice(0);
  const text = notes.length ? `[Since your last reply: ${notes.join(" ")}]\n\n${userText}` : userText;
  session.messages.push(llm.userMessage(text));

  const system = opts.voice ? `${systemPrompt(cfg)}\n\n${VOICE_NOTE}` : systemPrompt(cfg);

  let answerText = "";
  const stats: TurnStats = {
    models: [],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    apiCalls: 0,
    toolCalls: [],
    stopReason: null,
    outcome: "answered",
    unmatchedAmounts: [],
  };

  let retryNote = false;
  try {
    for (let round = 0; ; round++) {
      if (round >= cfg.maxToolRoundsPerTurn) {
        session.messages.length = checkpoint;
        emit({ type: "notice", level: "warn", text: "That took too many steps. Try a more specific question." });
        return { ...stats, outcome: "round_cap" };
      }

      // Last allowed round: no more tool calls, so the shopper gets an answer
      // built from what was already found instead of a "too many steps" notice.
      // tool_choice alone isn't enough: some gateways (OmniRoute's Antigravity
      // route) ignore it, and Gemini then repeats earlier calls even with no
      // tools defined. An explicit instruction gets the answer.
      const lastRound = round === cfg.maxToolRoundsPerTurn - 1;
      const notes = [retryNote ? TEXT_CALL_NOTE : "", lastRound ? FINAL_ROUND_NOTE : ""].filter(Boolean);
      retryNote = false;
      // Round text is held back while it could still be a text-written tool call.
      let roundText = "";
      let held = "";
      let textCall = false;
      const reply = await llm
        .round({
          system: notes.length ? `${system}\n\n${notes.join("\n\n")}` : system,
          tools: tools.definitions,
          messages: session.messages,
          ...(lastRound ? { toolChoice: "none" as const } : {}),
          onText: (delta) => {
            if (textCall) return;
            roundText += delta;
            const state = textCallState(roundText);
            if (state === "call") {
              textCall = true;
              held = "";
              return;
            }
            if (state === "maybe") {
              held += delta;
              return;
            }
            const out = held + delta;
            held = "";
            answerText += out;
            emit({ type: "text", delta: out });
          },
        })
        .catch((err: unknown) => {
          throw new LlmCallError(err);
        });
      stats.apiCalls++;
      if (!stats.models.includes(reply.model)) stats.models.push(reply.model);
      stats.usage.input_tokens += reply.usage.input_tokens;
      stats.usage.output_tokens += reply.usage.output_tokens;
      stats.usage.cache_read_input_tokens += reply.usage.cache_read_input_tokens;
      stats.usage.cache_creation_input_tokens += reply.usage.cache_creation_input_tokens;
      stats.stopReason = reply.stopReason;

      if (reply.outcome === "refusal") {
        session.messages.length = checkpoint;
        emit({ type: "notice", level: "info", text: "I can't help with that one. Ask me about products, stores or stock." });
        return { ...stats, outcome: "refused" };
      }

      // Text that was still held when the round ended was never a tool call.
      if (held && !textCall) {
        answerText += held;
        emit({ type: "text", delta: held });
      }

      const toolUses = reply.toolCalls;
      if (textCall && toolUses.length === 0) {
        // Drop the round (nothing ran) and ask again; the round cap still bounds retries.
        console.warn(`[guard] session=${session.id} text-written tool call dropped, asking again`);
        retryNote = true;
        continue;
      }

      session.messages.push(...reply.messages);

      if (reply.outcome === "pause") continue;

      if (toolUses.length === 0) break;

      if (reply.stopReason === "max_tokens") {
        throw new Error("Tool input truncated at max_tokens");
      }

      stats.toolCalls.push(...toolUses.map((b) => b.name));

      const runOne = async (block: (typeof toolUses)[number]) => {
        emit({ type: "tool", name: block.name, status: "start" });
        // Diagnostics only (off by default): which tools the model calls, with what input.
        if (process.env.AGENT_DEBUG_TOOLS === "1") console.log(`[tool] session=${session.id} round=${round} ${block.name} ${JSON.stringify(block.input).slice(0, 300)}`);
        const exec = await tools.execute(block, {
          occ,
          req,
          cart: session.cart,
          sessionId: session.id,
          ...(session.principal && !session.principal.startsWith("token:") ? { customerUid: session.principal } : {}),
          confirmations: session.confirmations,
          transcript: session.transcript,
          siteChannel: cfg.siteChannel,
          ...(deps.onWatch && session.principal && !session.principal.startsWith("token:")
            ? { onWatch: (code: string, on: boolean) => deps.onWatch!(session.principal!, code, on) }
            : {}),
          limits: { maxQtyPerLine: cfg.maxQtyPerLine, maxCartValue: cfg.maxCartValue },
        });
        emit({ type: "tool", name: block.name, status: exec.result.is_error ? "error" : "done" });
        if (exec.output) {
          for (const p of exec.output.prices) session.knownAmounts.add(p);
          if (exec.output.ui) emit({ type: "ui", block: exec.output.ui });
          const c = exec.output.cartChanged;
          if (c) emit({ type: "cart_changed", userId: c.userId, cartId: c.cartId, totalUnits: c.totalUnits });
        }
        return exec.result;
      };
      // Read-only tools are independent: run them in parallel. Cart writes
      // depend on order (and on one cart being created), so a step with any
      // write runs its calls one at a time, in the order the model gave.
      const hasWrite = toolUses.some((b) => tools.tierOf(b.name) !== "read");
      const executions = hasWrite ? [] : await Promise.all(toolUses.map(runOne));
      if (hasWrite) for (const block of toolUses) executions.push(await runOne(block));
      session.messages.push(...llm.toolResults(executions));
      // Separate prose from successive rounds in the panel.
      if (answerText && !answerText.endsWith("\n")) {
        answerText += "\n\n";
        emit({ type: "text", delta: "\n\n" });
      }
    }

    const unmatched = unmatchedAmounts(answerText, session.knownAmounts);
    stats.unmatchedAmounts = unmatched;
    if (unmatched.length) {
      console.warn(`[guard] session=${session.id} unmatched amounts: ${unmatched.join(", ")}`);
      emit({
        type: "notice",
        level: "warn",
        text: "Some amounts in this reply don't match catalog prices. The prices on the product cards are the ones that apply.",
      });
    }
    return stats;
  } catch (err) {
    session.messages.length = checkpoint;
    session.notes.unshift(...notes);
    throw err;
  }
}
