// Decides, per shopper message, who answers: the model (with vector search
// and live Commerce data as tools) or the catalog directly without a model.
//
//   model | Commerce | route
//   ------+----------+---------------------------------------------------------
//   up    | up       | agent: LLM answers, starting from vector search, with live price/stock
//   up    | down     | agent_index_only: LLM answers from the vector index (dated last known prices)
//   down  | up       | catalog_direct: vector index finds matches, Commerce prices them, template reply
//   down  | down     | catalog_direct with an index, else unavailable
//
// A model failure mid-turn falls through to catalog_direct for that message.

export type Route = "agent" | "agent_index_only" | "catalog_direct" | "unavailable";

export interface RouteInputs {
  llmUp: boolean;
  commerceUp: boolean;
  /** A vector index is configured (CHROMA_URL). */
  index: boolean;
}

export function chooseRoute({ llmUp, commerceUp, index }: RouteInputs): Route {
  if (llmUp) return commerceUp ? "agent" : index ? "agent_index_only" : "agent";
  return commerceUp || index ? "catalog_direct" : "unavailable";
}

/** Notice shown when the model isn't answering. */
export function directReason(llmReason: string | undefined, commerceUp: boolean): string {
  const why = llmReason ? ` (${llmReason})` : "";
  return commerceUp
    ? `The AI assistant is unavailable right now${why}, so these results come straight from the store catalog.`
    : `The AI assistant and the live catalog are both unavailable right now${why}, so these results come from the saved product index.`;
}

/** Short, shopper-safe reason for a model failure (no provider error text). */
export function llmFailureReason(err: unknown): string {
  const status = err instanceof Error && "status" in err ? (err as { status?: unknown }).status : undefined;
  if (status === 429) return "busy or out of quota";
  if (status === 401 || status === 403) return "not authorised";
  if (typeof status === "number" && status >= 500) return "service error";
  if (typeof status === "number") return "request rejected";
  return "not reachable";
}
