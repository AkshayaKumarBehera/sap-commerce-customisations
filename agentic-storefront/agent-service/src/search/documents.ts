// Turns OCC products and reviews into the chunks stored in the vector index.
// Only text that rarely changes goes in the embedded text. Price is metadata
// for filtering, never part of the text, and stock is left out entirely: both
// are read live from OCC when the agent answers.
import type { Product, Review } from "../occ/types.ts";
import { flattenSpecs, plainName, untrusted } from "../tools/format.ts";

export type ChunkKind = "description" | "specs" | "review";

export interface ChunkMetadata {
  [key: string]: string | number | string[];
  code: string;
  kind: ChunkKind;
  name: string;
  brand: string;
  categories: string[];
  /** Price when indexed, for coarse filtering only. -1 when the product had none. */
  price: number;
}

export interface Chunk {
  id: string;
  text: string;
  metadata: ChunkMetadata;
}

// all-MiniLM-L6-v2 reads ~256 word pieces; longer text is cut off, so keep
// each chunk to one focused passage.
const MAX_CHUNK_CHARS = 1000;
const MAX_SPECS = 25;
const MAX_REVIEWS = 10;

export function productChunks(p: Product, reviews: Review[] = []): Chunk[] {
  const name = plainName(p.name, p.code);
  const categories = (p.categories ?? []).flatMap((c) => c.name ?? c.code ?? []);
  const brand = untrusted(p.manufacturer, 80) ?? "";
  const metadata = (kind: ChunkKind): ChunkMetadata => ({
    code: p.code,
    kind,
    name,
    brand,
    categories,
    price: typeof p.price?.value === "number" ? p.price.value : -1,
  });
  const heading = [name, brand && `by ${brand}`, categories.length && `(${categories.join(", ")})`].filter(Boolean).join(" ");
  const clip = (s: string) => (s.length > MAX_CHUNK_CHARS ? s.slice(0, MAX_CHUNK_CHARS) : s);

  const chunks: Chunk[] = [];
  const about = [untrusted(p.summary, MAX_CHUNK_CHARS), untrusted(p.description, MAX_CHUNK_CHARS)].filter(Boolean).join(" ");
  chunks.push({ id: `${p.code}#description`, text: clip(`${heading}. ${about}`.trim()), metadata: metadata("description") });

  const specs = [...flattenSpecs(p.classifications)].slice(0, MAX_SPECS).map(([k, v]) => `${k}: ${v}`);
  if (specs.length) {
    chunks.push({ id: `${p.code}#specs`, text: clip(`${heading}. Specifications: ${specs.join("; ")}`), metadata: metadata("specs") });
  }

  reviews.slice(0, MAX_REVIEWS).forEach((r, i) => {
    const text = untrusted(`${r.headline ?? ""}. ${r.comment ?? ""}`, MAX_CHUNK_CHARS - name.length - 20);
    if (!text || text === ".") return;
    chunks.push({ id: `${p.code}#review-${i}`, text: `Review of ${name}: ${text}`, metadata: metadata("review") });
  });
  return chunks;
}
