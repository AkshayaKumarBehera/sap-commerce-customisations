// Phase 5a search relevance A/B (design §11 exit criterion): offline comparison of three rankings on
// labelled queries per site:
//   A keyword  - Solr through OCC /products/search (what search_products uses)
//   B semantic - the Chroma vector index (what semantic_search uses; best chunk per product)
//   C hybrid   - reciprocal rank fusion of A and B
// Relevance labels: every product any system returns in its top 10 is pooled and graded 0/1/2 for
// the query by an LLM judge. Grades are cached in eval/relevance/judgments-<site>.json (reviewable,
// so re-runs are deterministic and only new pairs are judged).
// Usage (judge settings are explicit so a paid key is never used by accident):
//   JUDGE_BASE_URL=http://localhost:20128/v1 JUDGE_MODEL=... JUDGE_API_KEY=... \
//     node --env-file-if-exists=.env --import tsx eval/relevance.ts [site ...]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig, type Config } from "../src/config.ts";
import { OccClient } from "../src/occ/client.ts";
import type { Product, ProductSearchPage } from "../src/occ/types.ts";
import { ChromaCatalogIndex } from "../src/search/catalog-index.ts";
import { rankProducts } from "../src/search/rank.ts";
import { plainName } from "../src/tools/format.ts";

const K = 10;
const RRF_K = 60;
const SYSTEMS = ["keyword", "semantic", "hybrid", "semantic_cat"] as const;
type System = (typeof SYSTEMS)[number];
type Query = { id: string; type: "keyword" | "intent"; q: string };
type Grades = Record<string, Record<string, number>>; // query id -> product code -> 0/1/2

const judge = { url: process.env.JUDGE_BASE_URL, model: process.env.JUDGE_MODEL, key: process.env.JUDGE_API_KEY };
if (!judge.url || !judge.model || !judge.key) throw new Error("Set JUDGE_BASE_URL, JUDGE_MODEL and JUDGE_API_KEY explicitly");
const dir = new URL("./relevance/", import.meta.url);
const sites = process.argv.slice(2).length ? process.argv.slice(2) : ["electronics-spa", "powertools-spa"];

// ---- the three systems ----

async function keyword(occ: OccClient, q: string): Promise<string[]> {
  const page = await occ.get<ProductSearchPage>("/products/search", { query: q, pageSize: K, fields: "products(code)" }, {});
  return (page.products ?? []).map((p) => p.code);
}

/** B: semantic_search's ranking without categories (best chunk per product). D: with the categories
 * the model picked for the request, as semantic_search ranks when the agent passes them. */
async function semantic(index: ChromaCatalogIndex, q: string, categories: string[] = []): Promise<string[]> {
  const hits = await index.query(q, {}, K * 8);
  return rankProducts(hits, K, categories).map((p) => p.code);
}

/** The categories the agent's model would pass for a request (the same choice semantic_search offers it). */
async function pickCategories(q: string, storeCategories: string[]): Promise<string[]> {
  const prompt =
    `A shopper asks an online store: "${q}".\nThe store's product categories: ${storeCategories.join("; ")}.\n` +
    `Which of these categories hold the kind of product the shopper wants? Leave the list empty if any kind could fit. ` +
    `Reply with JSON only: an array of category names copied exactly, at most 3.`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`${judge.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${judge.key}` },
      body: JSON.stringify({ model: judge.model, temperature: 0, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) {
      await new Promise((r) => setTimeout(r, 5000 * attempt));
      continue;
    }
    const text = ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content ?? "";
    try {
      const arr = JSON.parse(/\[[\s\S]*\]/.exec(text.replace(/<think>[\s\S]*?<\/think>/g, ""))?.[0] ?? "[]") as unknown[];
      return arr.filter((c): c is string => typeof c === "string" && storeCategories.includes(c));
    } catch {
      // retry
    }
  }
  return [];
}

/** Reciprocal rank fusion: score(d) = sum 1/(k + rank). */
export function rrf(lists: string[][], k = RRF_K, n = K): string[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((c, i) => score.set(c, (score.get(c) ?? 0) + 1 / (k + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([c]) => c);
}

// ---- metrics ----

const dcg = (gains: number[]) => gains.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
export function ndcg(ranked: string[], grades: Record<string, number>, k = K): number {
  const ideal = dcg(Object.values(grades).sort((a, b) => b - a).slice(0, k));
  return ideal ? dcg(ranked.slice(0, k).map((c) => grades[c] ?? 0)) / ideal : 0;
}
const relevant = (g: Record<string, number>) => Object.entries(g).filter(([, v]) => v >= 1).map(([c]) => c);
const precisionAt = (ranked: string[], g: Record<string, number>, k: number) => ranked.slice(0, k).filter((c) => (g[c] ?? 0) >= 1).length / k;
const recallAt = (ranked: string[], g: Record<string, number>, k: number) => {
  const rel = relevant(g);
  return rel.length ? ranked.slice(0, k).filter((c) => (g[c] ?? 0) >= 1).length / rel.length : 0;
};
const mrr = (ranked: string[], g: Record<string, number>) => {
  const i = ranked.findIndex((c) => (g[c] ?? 0) >= 1);
  return i < 0 ? 0 : 1 / (i + 1);
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** 95% bootstrap CI of the mean paired difference (deterministic seed). */
function bootstrapCI(diffs: number[], n = 4000): [number, number] {
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const means = Array.from({ length: n }, () => mean(diffs.map(() => diffs[Math.floor(rand() * diffs.length)]!))).sort((a, b) => a - b);
  return [means[Math.floor(n * 0.025)]!, means[Math.floor(n * 0.975)]!];
}

// ---- judge ----

async function describe(occ: OccClient, code: string): Promise<string> {
  const p = await occ.get<Product>(`/products/${encodeURIComponent(code)}`, { fields: "code,name,summary,description,categories(name)" }, {}).catch(() => undefined);
  if (!p) return `${code}: (unavailable)`;
  const text = (p.summary || p.description || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
  return `${code}: ${plainName(p.name, code)} | categories: ${(p.categories ?? []).map((c) => c.name).filter(Boolean).join(", ")} | ${text}`;
}

async function grade(site: string, q: string, products: string[]): Promise<Record<string, number>> {
  const prompt =
    `You judge search results for the online store "${site}". For the shopper's search "${q}", grade each product:\n` +
    `2 = exactly what they're looking for, 1 = related and useful (e.g. an accessory or a reasonable alternative), 0 = not relevant.\n` +
    `Judge only from the product data. Reply with JSON only: {"<code>": <grade>, ...} covering every code.\n\n` +
    products.join("\n");
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`${judge.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${judge.key}` },
      body: JSON.stringify({ model: judge.model, temperature: 0, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) {
      console.warn(`[judge] ${res.status}, retrying`);
      await new Promise((r) => setTimeout(r, 5000 * attempt));
      continue;
    }
    const text = ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content ?? "";
    const json = /\{[\s\S]*\}/.exec(text.replace(/<think>[\s\S]*?<\/think>/g, ""))?.[0];
    try {
      const parsed = JSON.parse(json ?? "{}") as Record<string, unknown>;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) if ([0, 1, 2].includes(Number(v))) out[k] = Number(v);
      return out;
    } catch {
      console.warn("[judge] unparsable reply, retrying");
    }
  }
  throw new Error(`judge failed for "${q}"`);
}

// ---- run ----

const report: string[] = [];
for (const site of sites) {
  const base = loadConfig();
  const cfg: Config = { ...base, baseSite: site, chromaCollection: `${site}-catalog` };
  const occ = new OccClient(cfg);
  const index = new ChromaCatalogIndex(cfg);
  const queries = JSON.parse(readFileSync(new URL(`queries-${site}.json`, dir), "utf8")) as Query[];
  const gradesFile = new URL(`judgments-${site}.json`, dir);
  const stored = existsSync(gradesFile) ? (JSON.parse(readFileSync(gradesFile, "utf8")) as { judge: string; grades: Grades }) : { judge: judge.model!, grades: {} as Grades };

  const storeCategories = await index.productCategories();
  const picksFile = new URL(`categories-${site}.json`, dir);
  const picks = existsSync(picksFile) ? (JSON.parse(readFileSync(picksFile, "utf8")) as { model: string; picks: Record<string, string[]> }) : { model: judge.model!, picks: {} as Record<string, string[]> };

  const ranked: Record<string, Record<System, string[]>> = {};
  for (const q of queries) {
    if (!picks.picks[q.id]) {
      picks.picks[q.id] = await pickCategories(q.q, storeCategories);
      writeFileSync(picksFile, JSON.stringify(picks, null, 1) + "\n");
    }
    const [kw, sem, semCat] = await Promise.all([keyword(occ, q.q), semantic(index, q.q), semantic(index, q.q, picks.picks[q.id])]);
    ranked[q.id] = { keyword: kw, semantic: sem, hybrid: rrf([kw, sem]), semantic_cat: semCat };
    const pool = [...new Set(SYSTEMS.flatMap((s) => ranked[q.id]![s]))];
    const known = stored.grades[q.id] ?? {};
    const missing = pool.filter((c) => known[c] === undefined);
    if (missing.length) {
      const graded = await grade(site, q.q, await Promise.all(missing.map((c) => describe(occ, c))));
      stored.grades[q.id] = { ...known, ...Object.fromEntries(missing.map((c) => [c, graded[c] ?? 0])) };
      writeFileSync(gradesFile, JSON.stringify(stored, null, 1) + "\n");
    }
    process.stdout.write(`[${site}] ${q.id} pool ${pool.length}, judged ${missing.length}\n`);
  }

  const perQuery = (s: System, f: (r: string[], g: Record<string, number>) => number, type?: Query["type"]) =>
    queries.filter((q) => !type || q.type === type).map((q) => f(ranked[q.id]![s], stored.grades[q.id] ?? {}));
  const row = (s: System, type?: Query["type"]) => ({
    ndcg: mean(perQuery(s, (r, g) => ndcg(r, g), type)),
    p5: mean(perQuery(s, (r, g) => precisionAt(r, g, 5), type)),
    r10: mean(perQuery(s, (r, g) => recallAt(r, g, 10), type)),
    mrr: mean(perQuery(s, mrr, type)),
    zero: perQuery(s, (r) => (r.length ? 0 : 1), type).reduce((a, b) => a + b, 0),
  });
  const fmt = (x: number) => x.toFixed(3);
  report.push(`\n## ${site} (${queries.length} queries; judge ${stored.judge})\n`);
  for (const type of [undefined, "keyword", "intent"] as const) {
    report.push(`\n**${type ? `${type} queries` : "all queries"}**\n\n| System | nDCG@10 | P@5 | R@10 | MRR | zero results |\n|---|---|---|---|---|---|`);
    for (const s of SYSTEMS) {
      const r = row(s, type);
      report.push(`| ${s} | ${fmt(r.ndcg)} | ${fmt(r.p5)} | ${fmt(r.r10)} | ${fmt(r.mrr)} | ${r.zero} |`);
    }
  }
  report.push(`\n**A/B (paired nDCG@10 per query, all queries)**\n\n| Comparison | mean diff | 95% CI | wins / ties / losses |\n|---|---|---|---|`);
  for (const [a, b] of [["semantic", "keyword"], ["hybrid", "keyword"], ["hybrid", "semantic"], ["semantic_cat", "semantic"], ["semantic_cat", "keyword"]] as const) {
    const da = perQuery(a, (r, g) => ndcg(r, g));
    const db = perQuery(b, (r, g) => ndcg(r, g));
    const diffs = da.map((x, i) => x - db[i]!);
    const [lo, hi] = bootstrapCI(diffs);
    const wins = diffs.filter((d) => d > 1e-9).length;
    const losses = diffs.filter((d) => d < -1e-9).length;
    report.push(`| ${a} vs ${b} | ${fmt(mean(diffs))} | [${fmt(lo)}, ${fmt(hi)}] | ${wins} / ${diffs.length - wins - losses} / ${losses} |`);
  }
  writeFileSync(new URL(`rankings-${site}.json`, dir), JSON.stringify(ranked, null, 1) + "\n");
}

const out = new URL("../.claude/hillclimb/search-quality/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("results.md", out), `# Search relevance A/B (semantic_cat: ranked by the categories the model picks)\n\nRun ${new Date().toISOString().slice(0, 16)}Z. Metrics: graded nDCG@10 (gains 2^g-1), precision@5 and recall@10 (grade >= 1), MRR. Pool = union of each system's top 10; grades by the LLM judge, cached in eval/relevance/judgments-<site>.json.\n${report.join("\n")}\n`);
console.log(report.join("\n"));
