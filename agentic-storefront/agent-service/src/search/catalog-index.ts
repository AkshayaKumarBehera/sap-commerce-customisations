import { productCategories } from "./rank.ts";
import { ChromaClient, type Collection, type Where } from "chromadb";
import { DefaultEmbeddingFunction } from "@chroma-core/default-embed";
import type { Config } from "../config.ts";
import type { Chunk, ChunkKind, ChunkMetadata } from "./documents.ts";

export interface IndexFilter {
  minPrice?: number;
  maxPrice?: number;
}

export interface IndexHit {
  code: string;
  kind: ChunkKind;
  text: string;
  /** Cosine distance: lower is closer. */
  distance: number;
  name: string;
  brand: string;
  categories: string[];
  /** Price when indexed (-1 if none). Filtering only; never shown as a current price. */
  indexedPrice: number;
}

/** What the semantic_search tool needs; tests pass a fake. */
export interface CatalogSearch {
  query(text: string, filter: IndexFilter, limit: number): Promise<IndexHit[]>;
  /** When the index was built (ISO timestamp), if known. */
  builtAt?(): Promise<string | undefined>;
}

/** Builds a Chroma `where` clause; the indexed price is a coarse filter that the tool re-checks live. */
export function whereClause({ minPrice, maxPrice }: IndexFilter): Where | undefined {
  const parts: Where[] = [];
  if (minPrice !== undefined) parts.push({ price: { $gte: minPrice } });
  if (maxPrice !== undefined) parts.push({ price: { $lte: maxPrice } }, { price: { $gte: 0 } });
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : { $and: parts };
}

/**
 * The site's catalog in Chroma, embedded locally with all-MiniLM-L6-v2
 * (Chroma's default model, run in-process: no API key, no per-call cost).
 */
export class ChromaCatalogIndex implements CatalogSearch {
  private readonly client: ChromaClient;
  private readonly embedder = new DefaultEmbeddingFunction();
  private collection?: Promise<Collection>;

  constructor(private readonly cfg: Pick<Config, "chromaUrl" | "chromaCollection">) {
    if (!cfg.chromaUrl) throw new Error("CHROMA_URL is not set");
    const url = new URL(cfg.chromaUrl);
    this.client = new ChromaClient({
      host: url.hostname,
      port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      ssl: url.protocol === "https:",
    });
  }

  private open(): Promise<Collection> {
    // Retry on the next call if the first attempt failed (e.g. Chroma not up yet).
    this.collection ??= this.client
      .getCollection({ name: this.cfg.chromaCollection, embeddingFunction: this.embedder })
      .catch((err: unknown) => {
        this.collection = undefined;
        throw err;
      });
    return this.collection;
  }

  async query(text: string, filter: IndexFilter, limit: number): Promise<IndexHit[]> {
    const collection = await this.open();
    const result = await collection.query<ChunkMetadata>({
      queryTexts: [text],
      nResults: limit,
      where: whereClause(filter),
      include: ["documents", "metadatas", "distances"],
    });
    return (result.rows()[0] ?? []).flatMap((row) =>
      row.metadata
        ? [
            {
              code: row.metadata.code,
              kind: row.metadata.kind,
              text: row.document ?? "",
              distance: row.distance ?? 1,
              name: row.metadata.name,
              brand: row.metadata.brand,
              categories: row.metadata.categories,
              indexedPrice: row.metadata.price,
            },
          ]
        : [],
    );
  }

  /** The store's product categories (not brands) of the indexed products, for semantic_search. */
  async productCategories(): Promise<string[]> {
    const rows = await (await this.open()).get<ChunkMetadata>({ include: ["metadatas"] });
    return productCategories(rows.metadatas.flatMap((m) => (m ? [{ categories: m.categories ?? [], brand: m.brand ?? "" }] : [])));
  }

  async builtAt(): Promise<string | undefined> {
    const built = (await this.open()).metadata?.builtAt;
    return typeof built === "string" ? built : undefined;
  }

  /** Replaces the collection with a fresh one, so removed products drop out. */
  async rebuild(chunks: Chunk[], onProgress?: (done: number) => void): Promise<void> {
    await this.client.deleteCollection({ name: this.cfg.chromaCollection }).catch(() => undefined);
    this.collection = undefined;
    const collection = await this.client.getOrCreateCollection({
      name: this.cfg.chromaCollection,
      embeddingFunction: this.embedder,
      configuration: { hnsw: { space: "cosine" } },
      metadata: { builtAt: new Date().toISOString() },
    });
    const BATCH = 64;
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batch = chunks.slice(i, i + BATCH);
      await collection.upsert({
        ids: batch.map((c) => c.id),
        documents: batch.map((c) => c.text),
        metadatas: batch.map((c) => c.metadata),
      });
      onProgress?.(i + batch.length);
    }
  }
}
