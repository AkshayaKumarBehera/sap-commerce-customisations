// Proactive assistant (Phase 5b, design §6.4): per-user inbox of short, factual messages the store's
// events produce (order status changes, back in stock, idle cart, orders waiting for an approver).
// The chat panel shows them with a badge; each carries a prompt the user can send to the assistant,
// which then uses its normal tools (so anything that acts still goes through a Confirm card).
// Messages are templates built from Commerce data: no model runs per event, and nothing is ever
// done for the user automatically (design §6.4: "never an autonomous C-tier action").
// State is kept per instance, saved encrypted like MCP sign-ins when a store is configured.
import { randomUUID } from "node:crypto";
import type { EncryptedStore } from "../mcp/store.ts";

export type MessageKind = "order_status" | "approval_needed" | "back_in_stock" | "idle_cart";

export interface InboxMessage {
  id: string;
  kind: MessageKind;
  at: string;
  title: string;
  text: string;
  /** What the panel sends to the assistant when the user picks "Ask the assistant". */
  prompt: string;
  read: boolean;
  /** Dedupe key: the same event (e.g. order X approved) is only told once. */
  ref: string;
}

/** A signed-in user's cart as last reported by Commerce (for idle-cart reminders). */
export interface CartActivity {
  uid: string;
  code: string;
  /** Item count when known; -1 = has items (total > 0) but the count isn't in the event. */
  units: number;
  modifiedAt: number;
  /** modifiedAt of the cart version the user was already reminded about. */
  remindedFor?: number;
}

const MAX_PER_USER = 50;

export class Inbox {
  private readonly messages = new Map<string, InboxMessage[]>();
  /** product code -> users who asked for a back-in-stock alert through the assistant */
  private readonly watches = new Map<string, Set<string>>();
  /** product code -> last known availability, to notice "back" (from 0 to > 0) */
  readonly stock = new Map<string, number>();
  readonly carts = new Map<string, CartActivity>();
  /** product code -> when its back-in-stock event first failed (Commerce unreachable or still starting) */
  readonly pendingStock = new Map<string, number>();
  private saveTimer?: NodeJS.Timeout;

  constructor(
    private readonly store?: EncryptedStore,
    private readonly now: () => number = Date.now,
  ) {
    const saved = store?.load() as
      | { messages?: [string, InboxMessage[]][]; watches?: [string, string[]][]; stock?: [string, number][]; carts?: [string, CartActivity][]; pendingStock?: [string, number][] }
      | undefined;
    for (const [uid, list] of saved?.messages ?? []) this.messages.set(uid, list);
    for (const [code, uids] of saved?.watches ?? []) this.watches.set(code, new Set(uids));
    for (const [code, n] of saved?.stock ?? []) this.stock.set(code, n);
    for (const [code, c] of saved?.carts ?? []) this.carts.set(code, c);
    for (const [code, at] of saved?.pendingStock ?? []) this.pendingStock.set(code, at);
  }

  /** Adds a message unless one with the same ref exists; returns whether it was added. */
  add(uid: string, m: Omit<InboxMessage, "id" | "at" | "read">): boolean {
    const list = this.messages.get(uid) ?? [];
    if (list.some((x) => x.ref === m.ref)) return false;
    list.unshift({ ...m, id: randomUUID(), at: new Date(this.now()).toISOString(), read: false });
    this.messages.set(uid, list.slice(0, MAX_PER_USER));
    this.persist();
    return true;
  }

  list(uid: string): InboxMessage[] {
    return this.messages.get(uid) ?? [];
  }

  /** Marks unread messages read when they no longer apply (e.g. an approval someone already decided). */
  settle(uid: string, stillOpen: (m: InboxMessage) => boolean): number {
    let n = 0;
    for (const m of this.messages.get(uid) ?? []) {
      if (!m.read && !stillOpen(m)) {
        m.read = true;
        n++;
      }
    }
    if (n) this.persist();
    return n;
  }

  markRead(uid: string, ids?: string[]): number {
    let n = 0;
    for (const m of this.messages.get(uid) ?? []) {
      if (!m.read && (!ids || ids.includes(m.id))) {
        m.read = true;
        n++;
      }
    }
    if (n) this.persist();
    return n;
  }

  watch(uid: string, code: string, on: boolean): void {
    const set = this.watches.get(code) ?? new Set<string>();
    if (on) set.add(uid);
    else set.delete(uid);
    if (set.size) this.watches.set(code, set);
    else this.watches.delete(code);
    this.persist();
  }

  watchers(code: string): string[] {
    return [...(this.watches.get(code) ?? [])];
  }

  persist(): void {
    if (!this.store || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref();
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.store) return;
    try {
      this.store.save({
        messages: [...this.messages.entries()],
        watches: [...this.watches.entries()].map(([k, v]) => [k, [...v]]),
        stock: [...this.stock.entries()],
        carts: [...this.carts.entries()],
        pendingStock: [...this.pendingStock.entries()],
      });
    } catch (err) {
      console.error("[inbox] couldn't save:", err instanceof Error ? err.message : err);
    }
  }
}
