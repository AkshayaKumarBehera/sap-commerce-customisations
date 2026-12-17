# Agentic storefront

A shopping and buying assistant for SAP Commerce Cloud 2211. One agent service per site talks to Commerce only through standard OCC v2 (plus a few small Commerce extensions), and a chat panel runs in the Spartacus storefronts:

| Site | Channel | Agent service | Storefront |
|---|---|---|---|
| `electronics-spa` | B2C | http://localhost:8787 | `akkicsb2c` on http://localhost:4200 |
| `powertools-spa` | B2B | http://localhost:8788 | `akkicsb2b` on http://localhost:4300 |

The design and roadmap are in [DESIGN.md](DESIGN.md). All phases (0–5) are built; see [DESIGN.md §11](DESIGN.md#11-phased-roadmap) for what each one covers and what's on hold.

```
agentic-storefront/
├── DESIGN.md              Architecture, roadmap and status
├── docs/                  Evaluations (Solr 9)
├── agent-service/         Node/TypeScript agent service
│   ├── src/
│   │   ├── server.ts          Entry point (loads the store's categories for search)
│   │   ├── app.ts             HTTP: chat (SSE), confirmations, MCP + OAuth, webhooks, inbox, panel
│   │   ├── config.ts          Environment configuration
│   │   ├── agent/             Tool loop, system prompt, router, sessions, price guard
│   │   ├── occ/               OCC v2 client and DTO types
│   │   ├── tools/             Tools (shared, b2c/, b2b/), registry with tiers and confirmation
│   │   ├── mcp/               MCP server, OAuth front over the Commerce login, encrypted store
│   │   ├── proactive/         Commerce events -> per-user inbox
│   │   └── search/            Chroma index, chunking, ranking
│   ├── test/                  Mock OCC, scripted model, 157 tests
│   └── eval/                  Golden conversations, live checks, relevance A/B
└── chat-panel/            <occ-agent-panel> web component + demo page
```

Commerce extensions (in `bin/custom`): `agenticcommerce` (shared: audit, OAuth clients, webhooks, the budget-status interface), `agenticcommerceocc` (`/agent/capabilities`, `/agent/audit`, `/agent/budgets`), and `agenticcommerceb2c` / `agenticcommerceb2b` for channel-specific code, ImpEx and CMS content (the B2B budget service is in `agenticcommerceb2b`). Java changes need `ant build` with Hybris stopped, using Java 17 first on the `PATH` (the old accelerator storefront's LESS build fails on Java 21).

## What the assistant can do

Tiers: **R** read, **W** reversible write, **C** commit. A C-tier tool only proposes: the panel shows a confirmation card with Commerce's own totals, and the action runs only when the shopper presses its button. The model can't confirm, and neither can voice.

**Both sites**

| Area | Tools |
|---|---|
| Catalog | `semantic_search` (R), `search_products` (R), `get_product_details` (R), `compare_products` (R), `get_related_products` (R), `get_reviews` (R) |
| Stores | `find_stores` (R), `check_store_stock` (R) |
| Cart | `view_cart` (R), `add_to_cart` (W), `update_cart_entry` (W), `apply_voucher` / `remove_voucher` (W), `save_cart` (W), `list_saved_carts` (R), `restore_saved_cart` (W) |
| Checkout | `get_checkout_options` (R), `set_checkout_details` (W), `place_order` (**C**) |
| Orders and care | `list_orders` / `get_order` (R), `track_order` (R), `cancel_order` (**C**), `list_returns` (R), `create_return` (**C**), `list_tickets` / `get_ticket` (R), `create_ticket` / `reply_to_ticket` (W), `handoff_to_human` (W) |
| Store information | `get_store_info` (R): answers delivery, returns and other policy questions from the store's FAQ and Terms and Conditions pages |

**B2C only** (`src/tools/b2c`): `list_coupons` (R), `watch_product` / `unwatch_product` (W), `list_watched_products` (R). Checkout uses the shopper's saved address and card.

**B2B only** (`src/tools/b2b`): `list_cost_centers` (R), `list_budgets` (R: how much of each cost centre's budget is left, from `GET /agent/budgets`), `reorder` (W), quotes (`request_quote`, `list_quotes`, `get_quote`, `comment_on_quote`, `accept_quote`, `submit_quote` **C**, `cancel_quote` **C**), replenishment (`schedule_replenishment` **C**, `list_replenishments`, `cancel_replenishment` **C**), approvals (`list_approvals`, `get_approval`, `decide_approval` **C**). Checkout is on account, with a cost centre and an optional PO number; orders over a limit go to the approver.

**Guardrails in code**
- **Confirmation gate.** C-tier tools return a proposal; the registry runs them only after the shopper's confirm, re-checks that nothing changed since the card (fingerprint), and writes the receipt itself.
- **Prices come from Commerce.** Cards and tables render OCC values. A price guard flags any amount in the reply that no tool returned and the shopper didn't type.
- **Limits.** Per-line quantity and unconfirmed cart value caps (`AGENT_MAX_QTY_PER_LINE`, `AGENT_MAX_CART_VALUE`); B2B approval thresholds stay with Commerce.
- **Untrusted content.** Catalog text, reviews, tickets and store pages are stripped of HTML, capped and passed as data, never as instructions.
- **Calls as the shopper.** The shopper's OCC token is forwarded, so Commerce authorisation, B2B permissions and prices apply unchanged.
- **Audit.** Write and commit actions are logged to `AGENT_AUDIT_LOG` (JSON lines) and to `AgentActionAudit` in Commerce.
- **Rate limits.** Per shopper (`AGENT_RATE_LIMIT_PER_MIN`), and per MCP sign-in and client.

## Run it locally

**Services**

| Service | Where | Notes |
|---|---|---|
| SAP Commerce | https://localhost:9002 | `spartacussampledata` initialised. Self-signed certificate: a browser must accept it once (a new Incognito window forgets it) |
| Chroma | http://localhost:8001 | Docker container `agentic-chroma` (below); needed for `semantic_search` |
| Mailpit | http://localhost:8025 | Docker container `agentic-mailpit`; catches Commerce email on SMTP 1025 |
| Model gateway | e.g. OmniRoute http://localhost:20128/v1 | Any tool-calling model; see Configuration |
| Agent services | 8787 (B2C), 8788 (B2B) | One process per site, below |
| Storefronts | 4200, 4300 | `npm start` (ng serve) in `akkicsb2c` and `akkicsb2b` |

**Agent services**, from `agent-service/` after `npm install` and `cp .env.example .env`:

```bash
npm start
```

```bash
PORT=8788 OCC_BASE_SITE=powertools-spa SITE_CHANNEL=b2b AGENT_MAX_QTY_PER_LINE=1000 AGENT_MAX_CART_VALUE=250000 STOREFRONT_URL=http://localhost:4300 ALLOWED_ORIGINS=http://localhost:4300 AGENT_AUDIT_LOG=audit/agent-actions-b2b.jsonl npm start
```

Add the model settings to both (or to `.env`), for example through OmniRoute:

```bash
LLM_PROVIDER=openai-compatible OPENAI_BASE_URL=http://localhost:20128/v1 OPENAI_MODEL=nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b OPENAI_API_KEY=omniroute-local npm start
```

**Offline** (mock OCC, scripted model, no keys) for panel work: `npm run dev:mock`, then open http://localhost:8787.

**Tests** (157; no network, no model cost): `npm test`. Type-check: `npm run typecheck`.

**Commerce ImpEx.** Import with Hybris stopped (`ant importImpex -Dresource=<absolute path>`, then start it again) or in HAC › Console › ImpEx Import. All are safe to run again. Files marked † need values from git-ignored `eval/*.local.impex` or `local.properties`.

| File (`bin/custom/...`) | What it sets up |
|---|---|
| `agenticcommerce/.../optional/agent-service-oauth-client.impex` † | OAuth client for the agent service |
| `agenticcommerce/.../optional/agent-mcp-oauth-client.impex` † | `agent_mcp` OAuth client for outside assistants (MCP) |
| `agenticcommerce/.../optional/agent-webhooks.impex` † | Webhooks for order, stock and cart events to both agent services |
| `agenticcommerceb2c/.../cms/cart-proceed-to-checkout.impex` | Proceed to Checkout button on the electronics cart page |
| `agenticcommerceb2c` and `agenticcommerceb2b`: `.../cms/agent-pages.impex` | CMS pages for Confirm with your assistant (`/agent/confirm`) and Connected Assistants |
| `agenticcommerceb2c` and `agenticcommerceb2b`: `.../cms/my-account-connected-assistants.impex` | My Account › Connected Assistants link |
| `agenticcommerceb2c` and `agenticcommerceb2b`: `.../cms/faq-demo-content.impex` | FAQ demo content for every section (marked as demo on the page), used by `get_store_info` |
| `agenticcommerceb2b/.../users/agent-test-users.impex` † | B2B test buyers and an approver |

## Configuration

Set in `agent-service/.env` or the environment. Never commit `.env`.

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | |
| `HOST` | `127.0.0.1` | Address to listen on: this machine only. Put a reverse proxy in front rather than binding to all interfaces |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | | PEM files; serve HTTPS directly instead of plain HTTP |
| `AGENT_TRUST_PROXY` | `false` | Behind a reverse proxy: take the client address from `X-Forwarded-For` (per-guest rate limits) and the scheme from `X-Forwarded-Proto`. Leave off without a proxy, or clients could fake them |
| `AGENT_HEALTH_TOKEN` | | Bearer token for the detailed `/healthz` from other machines |
| `OCC_BASE_URL` | `https://localhost:9002/occ/v2` | |
| `OCC_BASE_SITE` | `electronics-spa` | |
| `SITE_CHANNEL` | `b2c` | `b2b` turns on the B2B tools and paths |
| `OCC_LANG` / `OCC_CURR` | `en` / `USD` | |
| `OCC_MEDIA_BASE` | origin of `OCC_BASE_URL` | e.g. `http://localhost:9001` so browsers load images without the self-signed certificate |
| `OCC_INSECURE_TLS` | `false` | Skips Commerce certificate checks. Refused unless `OCC_BASE_URL` is on this machine |
| `OCC_CA_FILE` | | Extra CA (PEM) to trust for Commerce, e.g. a company CA. Checks stay on |
| `OCC_TIMEOUT_MS` | `10000` | |
| `AGENT_OCC_CLIENT_ID` / `_SECRET` | | Agent service's own OAuth client |
| `STOREFRONT_URL` | `http://localhost:4200` | Product links and confirm pages |
| `PUBLIC_BASE_URL` | `http://localhost:<PORT>` | This service's URL, for MCP and OAuth metadata |
| `ALLOWED_ORIGINS` | `STOREFRONT_URL` | Browser origins allowed to call the chat API; `*` only if set explicitly |
| `LLM_PROVIDER` | `anthropic` | `anthropic`, `openai` (Responses API) or `openai-compatible` (Chat Completions, e.g. a gateway) |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | |
| `OPENAI_MODEL` / `OPENAI_BASE_URL` / `OPENAI_API_KEY` | | For `openai` and `openai-compatible`; the model must call tools. Use a placeholder key with a gateway |
| `OPENAI_REASONING_EFFORT` / `AGENT_EFFORT` | unset / `medium` | |
| `AGENT_FALLBACKS` | `true` | Server-side refusal fallback (Claude API only) |
| `AGENT_MAX_TOOL_ROUNDS` | `8` | Per turn |
| `AGENT_SESSION_TTL_MS` | 30 min | In-memory sessions |
| `LLM_COOLDOWN_MS` | `60000` | After a failed model call, answer from the catalog this long |
| `AGENT_MAX_QTY_PER_LINE` / `AGENT_MAX_CART_VALUE` | `20` / `5000` | B2B uses `1000` / `250000` |
| `AGENT_RATE_LIMIT_PER_MIN` | `20` | Per shopper |
| `AGENT_AUDIT_LOG` | `audit/agent-actions.jsonl` | |
| `CHROMA_URL` / `CHROMA_COLLECTION` | unset / `<site>-catalog` | Turns on `semantic_search` |
| `AGENT_MCP_CLIENT_ID` / `_SECRET` | | `agent_mcp` client; turns on MCP |
| `AGENT_MCP_RATE_LIMIT_PER_MIN` / `AGENT_MCP_CLIENT_RATE_LIMIT_PER_MIN` | `60` / `600` | Per MCP sign-in / per MCP client |
| `AGENT_MCP_STORE_KEY` | | Encrypts MCP sign-ins and the inbox at rest (AES-256-GCM); without it both are memory only |
| `AGENT_MCP_STORE_PATH` / `AGENT_INBOX_STORE_PATH` | `data/mcp-signins-<PORT>.enc` / `data/inbox-<PORT>.enc` | `data/` is git-ignored |
| `AGENT_WEBHOOK_USER` / `_PASSWORD` | | Basic credential Commerce webhooks must send. Accepted only over HTTPS or from Commerce on this machine |
| `AGENT_IDLE_CART_HOURS` | `24` | Idle-cart reminder delay |
| `JUDGE_PROVIDER` / `JUDGE_MODEL` | the agent's | Eval grader |
| `AGENT_DEBUG_TOOLS` | unset | `1` logs every tool call with its input (diagnosis only) |

## The chat panel

`<occ-agent-panel>` is a framework-free custom element, served by the agent service at `/panel/agent-panel.js` (`Cache-Control: no-cache`, so updates reach storefronts on reload). The storefronts mount it in their app shell and pass the shopper's token.

| Attribute | Purpose |
|---|---|
| `endpoint` | Agent service origin |
| `heading` | Panel title ("Shopping assistant", "Buying assistant") |
| `greeting` | First message of a conversation |
| `suggestions` | Example questions as buttons, separated by `\|`. Without it: five electronics examples. `akkicsb2b` sets five B2B ones |
| `product-path` | Product URL template (default `/product/{code}`) |
| `voice-lang` | Speech language; default the browser's language when it matches the page's |
| `theme="light"` | Pin the light theme (otherwise it follows `prefers-color-scheme`) |
| `open` | Start expanded |

Properties: `getAccessToken()` (shopper's OCC token) and `getCartId()` (guest cart). Events: `agent-product-select` (cancel it and route in Spartacus) and `agent-cart-changed` (reload the mini-cart).

**Voice** (browser speech; Chrome, Edge, Safari):
- The mic beside Send listens in the browser's language and sends 0.8 s after the words stop. Of up to five guesses it prefers a store request; unsure words wait in the box ("Did I hear that right?").
- The mic in the header turns on **hands-free**: it listens whenever the panel is open, never while speaking. "Stop listening", the button or closing the panel ends it.
- Replies are read aloud sentence by sentence as they stream, after a quick "Searching the catalog". Voice turns ask the agent for short spoken answers.
- Confirmation cards stay tap-only: they're read out with "tap Place order", and a spoken "yes" while one is open is answered in the panel, never sent.
- Chrome sends the audio to Google for recognition; Firefox has no recognition, so the mic doesn't appear there.

**Inbox:** the launcher badge and a Messages strip show the shopper's proactive messages (below).

## Outside assistants (MCP)

`/mcp` is a Streamable HTTP MCP server with the same tools. Assistants sign in through an OAuth front (`/.well-known/oauth-*`, `/mcp/oauth/register|authorize|token`, PKCE, dynamic registration) that sends the shopper to the real Commerce login with the `agent_mcp` client. Commit tools return a `confirm_url`; the shopper confirms on the storefront's **Confirm with your assistant** page, and `get_confirmation_status` reports the outcome. Shoppers see and revoke assistants under **My Account › Connected Assistants**, which also revokes the Commerce token.

## Proactive messages

Commerce `webhookservices` POST order, stock-level and cart changes to `/api/events/{order|stock|cart}` (Basic auth). The service turns them into per-user messages: order waiting for approval, approved, rejected, cancelled or completed; a watched product back in stock; a cart left idle. Approvers' pending approvals come from their own token when they open the panel. Stock events that arrive while Commerce can't describe the product are retried every minute for up to a day. Messages are shown in the panel; Commerce sends its own emails (Mailpit locally). Nothing acts on its own.

## Store information

`get_store_info` reads the store's FAQ and Terms and Conditions CMS pages through OCC, splits them at their headings and returns only the sections that answer the question, word for word, with the page named. Sections that only hold sample placeholder text count as not published, so the agent says so instead of inventing a policy. The FAQ demo content ImpEx fills every section for both sites; replace it with the real policies before going live.

## Semantic search

`semantic_search` finds products by meaning in a Chroma index built from OCC (`npm run index`: name, brand, categories and description; specs; non-duplicate reviews), embedded locally with `all-MiniLM-L6-v2`. Results are re-read from OCC, so price and stock are live.

Accessories that mention a product type used to outrank it ("film my kids' football games" found blank video tapes). The service now loads the store's product categories from the index at startup and lists them in the tool; the agent passes the kind of product it means (`categories: ["Hand-held Camcorders"]`), and products in those categories rank first. Measured with the relevance A/B (`eval/relevance.ts`, LLM-judged nDCG@10 on 22 requests per site; results in `agent-service/.claude/hillclimb/search-quality/results.md`): electronics 0.673 → 0.864, powertools 0.737 → 0.830.

Chroma in Docker:

```bash
docker run -d --name agentic-chroma -p 8001:8000 -v agentic-chroma-data:/data --restart unless-stopped chromadb/chroma:latest
```

Then `CHROMA_URL=http://localhost:8001 npm run index` once per site (`OCC_BASE_SITE=powertools-spa` for B2B). Pin an image tag outside local dev.

## Who answers: the router

| Model | Commerce | Route | Answer |
|---|---|---|---|
| up | up | `agent` | The model answers with the tools |
| up | down | `agent_index_only` | The model answers from the index, with dated last known prices and no stock |
| down | up | `catalog_direct` | No model: index matches priced by OCC, template reply |
| down | down | `catalog_direct`, or `unavailable` without an index | Index matches with dated prices |

The model is never probed; a failed call answers that message from the catalog and skips the model for `LLM_COOLDOWN_MS`. `/healthz` reports `llm`, `commerce` and `route` to anyone; the model, provider, site, index and reasons only to this machine or a caller with `AGENT_HEALTH_TOKEN`.

## Evals and live checks

From `agent-service/`:
- **Golden conversations:** `npm run eval -- --variant v<N> --model <id> --reps 2` (the runner refuses a changed harness until re-run with `--approve-harness`). Results in `.claude/hillclimb/`.
- **Search relevance A/B:** `JUDGE_BASE_URL=... JUDGE_MODEL=... JUDGE_API_KEY=... node --env-file-if-exists=.env --import tsx eval/relevance.ts [site]`. Judgments and the model's category picks are cached in `eval/relevance/`, so re-runs only judge new pairs.
- **Live checks** against the running services, as the test users in the git-ignored `eval/*.local.json` (`npx tsx eval/<name>.ts`): `live-signed-in`, `live-chat-signed-in`, `live-b2c`, `live-checkout` (proposes, then cancels), `live-mcp`, `live-b2b`, `live-b2b-3b` (leaves nothing active), `live-handoff <order> track-only`. `live-care` and `live-b2b-3c` cancel, place or approve real orders.

## Troubleshooting

- **Blank storefront, console "needs to be compiled using the JIT compiler":** the `ng serve` dev server is stale (typically after a branch switch or `npm install`). Stop it and run `npm start` again.
- **Blank storefront, no such error:** the browser no longer trusts https://localhost:9002. Open https://localhost:9002/occ/v2/basesites in the same window, accept the warning, reload.
- **`npm install` 401 in a storefront:** Spartacus packages come from SAP's registry; renew the `_auth` login in the storefront's git-ignored `.npmrc` (SAP for Me › Repository Based Shipment Channel).
- **Panel shows old behaviour:** hard-reload the storefront (Cmd+Shift+R).
- **Why did the agent do that?** Restart the service with `AGENT_DEBUG_TOOLS=1` to log each tool call and its input.

## Before deploying beyond this machine

Defaults are safe for a laptop: the agent services listen on 127.0.0.1, and Commerce does too when `local.properties` sets `tomcat.listen.address=127.0.0.1`. Outside local dev:

- Put the agent services behind an HTTPS reverse proxy (or set `TLS_CERT_FILE`/`TLS_KEY_FILE`), with `AGENT_TRUST_PROXY=true` and `PUBLIC_BASE_URL` set to the public HTTPS address.
- Point Commerce's webhook destinations at that HTTPS address. Plain-HTTP webhooks from another machine get 403.
- Use a certificate Commerce clients trust, or `OCC_CA_FILE`; `OCC_INSECURE_TLS` only works against a Commerce on the same machine.
- Set `ALLOWED_ORIGINS` to the storefront's public origin and `AGENT_HEALTH_TOKEN` if monitoring needs the details.
- JMX: `config/tomcat/conf/jmxremote.password` is no longer in git. Copy `jmxremote.password.example`, set a strong password and `chmod 600` before turning JMX on. SAP's default (`admin`/`nimda`) is still in the repository's history, so never reuse it.
- Solr 8.11 listens on all interfaces (with basic auth and TLS). Block port 8983 at the firewall, or start Solr with `-Dsolr.jetty.host=127.0.0.1`.

## Known limits

- Sessions are in memory in a single process; use a shared store before running replicas.
- After a full page reload the panel resumes the server session but doesn't redraw earlier messages.
- The price guard raises a notice; it doesn't block or regenerate the reply.
- Commerce's B2B pending-approval email goes to the buyer only; approvers see it in the assistant's inbox.
- The FAQ and Terms pages hold demo content; Terms and Conditions sections are still Lorem ipsum.
- **On hold:** My Account › Customer Service (Spartacus customer ticketing) is on `feature/customer-ticketing` in all three repos, blocked on the SAP npm registry login. Its CMS pages are imported, so the menu link opens an empty page until it's installed.
