# Phase 5c: Solr 9 evaluation

Date: 2026-12-01. Question: should semantic search move from the external vector store (Chroma, option A in DESIGN.md §6.3) into Commerce's own Solr, using Solr 9's dense vectors (option B)?

**Recommendation: keep option A for now. Do option B only as part of a planned Commerce patch upgrade, and only if a re-run of the 5a relevance A/B shows Solr kNN performs at least as well as Chroma.**

## 1. Where we are

| | This install |
|---|---|
| Commerce | 2211.15 (`bin/platform/build.number`) |
| Solr server | 8.11.2 (`solrserver.solr.server.version`) |
| SAP Solr plugins | `solr-hybris-customizations` 8.11.36 (`contrib/hybris/lib`) |
| SolrJ in `solrfacetsearch` | 8.11.2 |
| Vector support in Commerce search | None. There is no dense-vector field, kNN query or embedding value provider in `solrfacetsearch` or its config. |

Solr 8 has no dense-vector field type. `DenseVectorField` and the `{!knn}` query parser arrived in Solr 9.

Semantic search today (Phase 5a):
- The catalog lives in Chroma (Docker, port 8001), one collection per site: `electronics-spa-catalog` and `powertools-spa-catalog`.
- Each product has a few chunks (description, specs, reviews), embedded in-process with all-MiniLM-L6-v2 (384 dimensions).
- `semantic_search` finds candidate codes in Chroma, then reads live price and stock from OCC.

Measured uplift (`.claude/hillclimb/phase5-search/results.md`, 20 queries per site), nDCG@10 for semantic vs keyword:

| Site | Mean difference | 95% confidence interval |
|---|---|---|
| electronics-spa | +0.386 | [0.178, 0.590] |
| powertools-spa | +0.398 | [0.175, 0.599] |

Most of the gain comes from intent queries ("something to drill into concrete"). On those, keyword search often returns nothing at all.

## 2. What option B needs

### 2a. A Commerce patch upgrade first

- SAP supports Solr 9 on 2211 from patch 2211.16. This install is 2211.15, one patch below.
- An SAP knowledge base article says 8.11 remains the default in the local install package until about 2211.24.
- On CCv2, Solr 9.8 leaves the list of available versions on 15 July 2026, and SAP advises Solr 9.10 (KBA 3757770).
- In practice, then: upgrade Commerce to a current 2211 patch and run SAP's Solr 9 build. Don't upgrade Solr alone.

SAP has known-issue articles for this upgrade. They cover:
- class-not-found errors when deploying,
- `NoClassDefFoundError` when indexing on 2211.16 and later,
- `FastLRUCache` failing to load.

The last one applies to us (see 2b).

### 2b. Config-set changes found in this repo

File: `config/solr/instances/default/configsets/default/conf/`

| Where | Today | Solr 9 |
|---|---|---|
| `solrconfig.xml:52-55` | `solr.FastLRUCache`, `solr.LRUCache`, `solr.search.LRUCache` | Removed in Solr 9. Replace with `solr.CaffeineCache`. |
| `solrconfig.xml:9-13` | `<lib dir=".../contrib/analysis-extras/...">`, `.../contrib/hybris/lib` | Solr 9 renamed `contrib/` to `modules/`, and `analysis-extras` is enabled as a module. The SAP plugin jars must be SAP's Solr 9 build. |
| `solrconfig.xml` | `luceneMatchVersion` 8.11.2 | Set to the 9.x version. The index must be rebuilt in full; Solr 9 can't use 8.x index files across this upgrade. |
| `schema.xml` | Already uses point fields (`IntPointField`, `DatePointField`, ...), with no Trie fields | No change needed. |
| `schema.xml` | Language analysers (ICU, Japanese, Korean, Stempel) | Still in `analysis-extras`, which must be enabled as a module. |

Our custom `agenticcommerce` extensions don't touch the Solr config, so the upgrade itself is SAP's standard migration plus the cache lines above.

### 2c. Custom work for vectors

Commerce has no vector support even on Solr 9. We would have to build all of this:

1. **Schema:** a `DenseVectorField` type (384 dimensions, cosine similarity) and a vector field on the product document.
2. **Index time:** a `FieldValueProvider` that embeds the product text. The JVM would either have to run the model itself (MiniLM via ONNX Runtime) or call an embedding service. That adds a dependency to every full and update index run.
3. **Query time:** a custom search query step that embeds the shopper's query and adds `{!knn f=... topK=...}`, either alone or combined with the keyword query. Commerce's query building (`SearchQuery` → `FacetSearchQueryConverter`) has no hook for this, so it means a custom converter or populator.
4. **One vector per product:** Commerce indexes one Solr document per product (per catalog version and language). The 5a index has a few chunks per product, so the chunks would have to merge into one vector, or the documents would need a nested child scheme. That changes the thing we measured, so the uplift has to be measured again.
5. **Agent service:** `semantic_search` would call an OCC endpoint backed by this query instead of Chroma.

## 3. What option B gains

- No Chroma container, no separate index build, and no index going stale after a catalog sync. The normal Solr indexer cronjobs keep vectors current.
- Catalog visibility, stock, price filters and Adaptive Search boost rules apply in the same query. Today we apply them afterwards, by reading OCC.
- One search system to run and secure.

## 4. Costs and risks

- **Commerce patch upgrade.** This is the big item. It's worth doing for its own reasons (security fixes, the end of Solr 8 support), but too large to do just for vectors.
- **Custom Java** in the indexer and query path. SAP doesn't support it, and it has to be maintained across patches.
- **Embedding inside Commerce:** model files on every indexing node, plus extra CPU at index and query time.
- **Relevance unknown until measured:** one vector per product and Solr's HNSW settings may score differently from the chunked Chroma index.
- **Hybrid ranking:** 5a found no consistent gain from rank fusion (hybrid vs semantic: +0.038 [-0.015, 0.105] on electronics, and worse on powertools). So Solr's ability to combine keyword and kNN in one query is not a reason to move on its own.

## 5. Decision and triggers

Stay on option A. Reopen option B when any of these happens:

1. A Commerce patch upgrade to a current 2211 patch is planned anyway. Ship the Solr 9 migration (2a and 2b) with it, then try vectors (2c) behind a feature flag.
2. Keeping Chroma in sync with catalog changes becomes a real operational cost, for example frequent catalog updates or more sites.
3. Merchandisers need Adaptive Search rules to apply to semantic results.

## 6. When option B is taken up

1. Upgrade the Commerce patch and switch to SAP's Solr 9 (9.10 on CCv2). Apply the 2b config changes and reindex all sites. Before touching vectors, check that keyword search is unchanged: rerun `eval/relevance.ts` and compare the keyword row to the current results.
2. Add the vector field and value provider, and index electronics-spa only.
3. Add a `solr-knn` ranking system to `eval/relevance.ts` next to keyword, semantic and hybrid. Run the A/B with the same queries and the cached judgments, which grade only results already seen. Add judgments for any new results.
4. Switch `semantic_search` over only if `solr-knn` vs `semantic` shows no meaningful loss, with the 95% interval's lower bound above -0.05 on both sites. Then retire Chroma.

## Sources

- [SAP Community: SAP Commerce Cloud and Solr upgrade](https://community.sap.com/t5/crm-and-cx-questions/sap-commerce-cloud-and-solr-upgrade/qaq-p/13801176)
- SAP KBAs (need an SAP login):
  - [3414527](https://userapps.support.sap.com/sap/support/knowledge/en/3414527)
  - [3424311](https://userapps.support.sap.com/sap/support/knowledge/en/3424311)
  - [3500627](https://userapps.support.sap.com/sap/support/knowledge/en/3500627)
  - [3508726](https://userapps.support.sap.com/sap/support/knowledge/en/3508726)
  - [3757770](https://userapps.support.sap.com/sap/support/knowledge/en/3757770)
- Local: `bin/modules/search-and-navigation/solrserver/project.properties`, the config set above, and `.claude/hillclimb/phase5-search/results.md`.

The SAP patch numbers come from search summaries of those KBAs. Check them in SAP for Me before planning the upgrade.
