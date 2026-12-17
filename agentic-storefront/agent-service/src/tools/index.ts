import type { Config } from "../config.ts";
import { ChromaCatalogIndex } from "../search/catalog-index.ts";
import { b2cCustomerTools } from "./b2c/customer.ts";
import { cartTools } from "./cart.ts";
import { careTools } from "./care.ts";
import { approvalTools } from "./b2b/approvals.ts";
import { b2bCheckoutTools } from "./b2b/checkout.ts";
import { quoteTools } from "./b2b/quotes.ts";
import { replenishmentTools } from "./b2b/replenishment.ts";
import { budgetTools } from "./b2b/budgets.ts";
import { b2cCheckoutTools } from "./b2c/checkout.ts";
import { orderTools } from "./orders.ts";
import { catalogTools } from "./catalog.ts";
import { semanticSearchTool } from "./semantic.ts";
import { storeInfoTools } from "./store-info.ts";
import type { AgentTool } from "./types.ts";

/** The agent's tool set: OCC catalog and cart tools, plus semantic_search when CHROMA_URL is set. */
/** catalogCategories: the store's product categories, named in semantic_search for the model to pick from. */
export function createTools(cfg: Config, opts: { catalogCategories?: string[] } = {}): AgentTool[] {
  // Shared tools for every site; channel-specific ones only on their channel (src/tools/b2c, src/tools/b2b).
  const base = [...catalogTools, ...cartTools, ...orderTools, ...careTools, ...storeInfoTools, ...(cfg.siteChannel === "b2c" ? [...b2cCheckoutTools, ...b2cCustomerTools] : [...b2bCheckoutTools, ...budgetTools, ...quoteTools, ...replenishmentTools, ...approvalTools])];
  return cfg.chromaUrl ? [...base, semanticSearchTool(new ChromaCatalogIndex(cfg), opts.catalogCategories ?? [])] : base;
}
