// Builds the semantic search index: reads every searchable product and its
// reviews from OCC, chunks them, embeds them locally and replaces the Chroma
// collection. Re-run it after catalog changes. Usage: npm run index
import { loadConfig } from "../config.ts";
import { OccClient } from "../occ/client.ts";
import type { Product, ProductSearchPage, ReviewList } from "../occ/types.ts";
import { DETAIL_FIELDS } from "../tools/catalog.ts";
import { ChromaCatalogIndex } from "./catalog-index.ts";
import { productChunks, type Chunk } from "./documents.ts";

const PAGE_SIZE = 50;
const CONCURRENCY = 8;

const cfg = loadConfig();
if (!cfg.chromaUrl) throw new Error("Set CHROMA_URL (e.g. http://localhost:8000) to build the index");
const occ = new OccClient(cfg);

async function allProductCodes(): Promise<string[]> {
  const codes: string[] = [];
  for (let page = 0; ; page++) {
    const res = await occ.get<ProductSearchPage>(
      "/products/search",
      { query: "", currentPage: page, pageSize: PAGE_SIZE, fields: "products(code),pagination(DEFAULT)" },
      {},
    );
    codes.push(...(res.products ?? []).map((p) => p.code));
    if (page + 1 >= (res.pagination?.totalPages ?? 1)) break;
  }
  return [...new Set(codes)];
}

async function chunksFor(code: string): Promise<Chunk[]> {
  const path = `/products/${encodeURIComponent(code)}`;
  const [product, reviews] = await Promise.all([
    occ.get<Product>(path, { fields: DETAIL_FIELDS }, {}),
    occ.get<ReviewList>(`${path}/reviews`, { fields: "DEFAULT" }, {}).catch(() => ({ reviews: [] }) as ReviewList),
  ]);
  return productChunks(product, reviews.reviews);
}

const started = Date.now();
const codes = await allProductCodes();
console.log(`[index] ${codes.length} products in ${cfg.baseSite}`);

const chunks: Chunk[] = [];
let failed = 0;
for (let i = 0; i < codes.length; i += CONCURRENCY) {
  const batch = await Promise.all(
    codes.slice(i, i + CONCURRENCY).map((code) =>
      chunksFor(code).catch((err: unknown) => {
        failed++;
        console.warn(`[index] skipped ${code}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }),
    ),
  );
  chunks.push(...batch.flat());
}
// Boilerplate reviews (the sample data reuses a few lorem-ipsum templates on
// every product) would swamp real matches, so drop review texts that repeat
// across products.
const MAX_REVIEW_REPEATS = 2;
const reviewText = (c: Chunk) => c.text.slice(c.text.indexOf(": ") + 2);
const repeats = new Map<string, number>();
for (const c of chunks) if (c.metadata.kind === "review") repeats.set(reviewText(c), (repeats.get(reviewText(c)) ?? 0) + 1);
const before = chunks.length;
chunks.splice(0, chunks.length, ...chunks.filter((c) => c.metadata.kind !== "review" || (repeats.get(reviewText(c)) ?? 0) <= MAX_REVIEW_REPEATS));
if (chunks.length < before) console.log(`[index] dropped ${before - chunks.length} boilerplate reviews`);

const kinds = new Map<string, number>();
for (const c of chunks) kinds.set(c.metadata.kind, (kinds.get(c.metadata.kind) ?? 0) + 1);
console.log(`[index] ${chunks.length} chunks (${[...kinds].map(([k, n]) => `${n} ${k}`).join(", ")}); ${failed} products skipped`);

await new ChromaCatalogIndex(cfg).rebuild(chunks, (done) => {
  if (done % 640 === 0 || done === chunks.length) console.log(`[index] embedded ${done}/${chunks.length}`);
});
console.log(`[index] done: collection "${cfg.chromaCollection}" at ${cfg.chromaUrl} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
