import { randomUUID } from "node:crypto";
import type { CartState, ConfirmationStore } from "../tools/types.ts";

export interface Session {
  id: string;
  /** Append-only history in the provider's format; assistant turns are stored exactly as returned. */
  messages: unknown[];
  /** Prices from tool results plus amounts the shopper typed, for the guard. */
  knownAmounts: Set<number>;
  busy: boolean;
  updatedAt: number;
  /** The OCC cart this conversation adds to (anonymous guid, or the signed-in shopper's cart code). */
  cart: CartState;
  /**
   * The signed-in shopper this conversation belongs to (OCC uid), set on the
   * first signed-in message. A session never moves to another shopper or back
   * to anonymous: that starts a new conversation (design §5).
   */
  principal?: string;
  /** Commit-tier proposals waiting for the shopper's Confirm / Cancel. */
  confirmations: ConfirmationStore;
  /**
   * Things that happened outside a model turn (an order confirmed on a card),
   * told to the model at the start of the next turn so it doesn't contradict them.
   */
  notes: string[];
  /** Plain-text record of the conversation (shopper messages and replies), for a hand-off to customer service. */
  transcript: TranscriptLine[];
}

export interface TranscriptLine {
  from: "shopper" | "assistant";
  text: string;
}

/** Keeps the transcript to the most recent lines. */
export function record(session: Session, line: TranscriptLine, max = 40): void {
  if (!line.text.trim()) return;
  session.transcript.push({ from: line.from, text: line.text.trim().slice(0, 2000) });
  if (session.transcript.length > max) session.transcript.splice(0, session.transcript.length - max);
}

/**
 * In-memory sessions for Phase 0 (single instance). Swap for Redis when the
 * service runs with more than one replica.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly ttlMs: number) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  /** An existing session, without creating one. */
  get(id: string): Session | undefined {
    const s = this.sessions.get(id);
    if (s) s.updatedAt = Date.now();
    return s;
  }

  getOrCreate(id: string | undefined): Session {
    const existing = id ? this.sessions.get(id) : undefined;
    if (existing) {
      existing.updatedAt = Date.now();
      return existing;
    }
    const session: Session = {
      id: randomUUID(),
      messages: [],
      knownAmounts: new Set(),
      busy: false,
      updatedAt: Date.now(),
      cart: {},
      confirmations: new Map(),
      notes: [],
      transcript: [],
    };
    this.sessions.set(session.id, session);
    return session;
  }

  private sweep(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, s] of this.sessions) if (!s.busy && s.updatedAt < cutoff) this.sessions.delete(id);
  }
}
