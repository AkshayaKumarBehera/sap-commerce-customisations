import { createApp } from "./app.ts";
import { ChromaCatalogIndex } from "./search/catalog-index.ts";
import { loadConfig } from "./config.ts";
import { createProvider } from "./llm/index.ts";
import { OccClient } from "./occ/client.ts";
import { auditSinks, fileAudit, occAudit } from "./tools/audit.ts";
import { createTools } from "./tools/index.ts";
import { ToolRegistry } from "./tools/registry.ts";

const cfg = loadConfig();
const occ = new OccClient(cfg);
const audit = auditSinks(
  cfg.auditLog ? fileAudit(cfg.auditLog) : undefined,
  cfg.auditClient ? occAudit(occ, cfg.auditClient.id, cfg.auditClient.secret) : undefined,
);
// The store's product categories, so semantic_search can rank a request's product type first.
const catalogCategories = cfg.chromaUrl
  ? await new ChromaCatalogIndex(cfg).productCategories().catch((err: unknown) => {
      console.warn(`[search] categories unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return [] as string[];
    })
  : [];
if (catalogCategories.length) console.log(`[search] ${catalogCategories.length} product categories for semantic_search`);
const app = createApp({ cfg, llm: createProvider(cfg), occ, tools: new ToolRegistry(createTools(cfg, { catalogCategories }), audit) });

const host = cfg.host ?? "127.0.0.1";
app.listen(cfg.port, host, () => {
  console.log(`agent-service on ${cfg.tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${cfg.port}  site=${cfg.baseSite}  occ=${cfg.occBaseUrl}  provider=${cfg.provider}  model=${cfg.model}`);
});
