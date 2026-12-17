// Health of the two backends the router chooses between: the model API and
// Commerce. Both are read per chat message, so they stay cheap: the model is
// never probed (that would cost a request); Commerce is probed at most once
// per window, and only when no recent real call says how it is.
import type { OccClient } from "../occ/client.ts";

/** How long a recent result (or a model failure) is trusted before checking again. */
const COMMERCE_WINDOW_MS = 15_000;

export interface HealthSnapshot {
  llm: "up" | "down";
  commerce: "up" | "down";
  /** Why the model was last marked down, for logs and /healthz. */
  llmReason?: string;
}

export class HealthMonitor {
  private llmDownUntil = 0;
  private llmReason?: string;
  private probing?: Promise<boolean>;
  private now: () => number;

  constructor(
    private readonly occ: OccClient,
    private readonly llmCooldownMs: number,
    now: () => number = Date.now,
  ) {
    this.now = now;
  }

  /**
   * A model call failed (rate limit, no credits, auth, outage). Skip the model
   * for the cooldown; after it, the next message tries it again.
   */
  llmFailed(reason: string): void {
    this.llmDownUntil = this.now() + this.llmCooldownMs;
    this.llmReason = reason;
  }

  llmSucceeded(): void {
    this.llmDownUntil = 0;
    this.llmReason = undefined;
  }

  llmUp(): boolean {
    return this.now() >= this.llmDownUntil;
  }

  /** Commerce reachability from the latest real call in the window, else one shared probe. */
  async commerceUp(): Promise<boolean> {
    const { lastOkAt, lastDownAt } = this.occ;
    const latest = Math.max(lastOkAt, lastDownAt);
    if (latest && this.now() - latest < COMMERCE_WINDOW_MS) return lastOkAt >= lastDownAt;
    this.probing ??= this.occ
      .get("/products/search", { query: "", pageSize: 1, fields: "pagination(DEFAULT)" }, {})
      .then(() => true)
      .catch(() => this.occ.lastOkAt > this.occ.lastDownAt && this.occ.lastOkAt > latest)
      .finally(() => {
        this.probing = undefined;
      });
    return this.probing;
  }

  async snapshot(): Promise<HealthSnapshot> {
    return {
      llm: this.llmUp() ? "up" : "down",
      commerce: (await this.commerceUp()) ? "up" : "down",
      ...(this.llmReason && !this.llmUp() ? { llmReason: this.llmReason } : {}),
    };
  }
}
