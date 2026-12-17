# Agentic Storefront on SAP Commerce Cloud 2211 — Design

Status: Built through Phase 5 · Owner: akshay.uce@gmail.com · Date: 2026-10-28 · Updated: 2026-12-02

This is the target design. Where the implementation differs, an **As built** note says how; the [README](README.md) describes the running system, its tools, configuration and how to run it.

## 1. Goal

Add a conversational, goal-driven shopping experience ("find me a 4K camera under €800 that ships by Friday and add the battery grip") on top of the existing SAP Commerce Cloud 2211 backend in this repo, **without forking commerce logic into the AI layer**. The agent plans and talks; Commerce stays the system of record for catalog, price, stock, promotions, cart, checkout, B2B approvals and orders.

Three channels share one agent core:

1. **Embedded assistant** in the Composable Storefront (Spartacus) for the `electronics-spa`, `apparel-uk-spa` and `powertools-spa` sites.
2. **Headless agent channel**: an MCP server so external AI assistants (Claude, ChatGPT, procurement bots) can shop on behalf of a signed-in user.
3. **Proactive agent**: event-driven nudges (back in stock, approval pending, abandoned cart, shipment delayed).

Non-goals for v1: replacing the PDP/PLP UI, autonomous payment without user confirmation, LLM-generated pricing or promotions.

## 2. What this backend already gives us

From `config/localextensions.xml` and `bin/modules`, the agent can be built almost entirely on standard OCC v2 APIs:

| Capability | Extension(s) in this repo | Agent use |
|---|---|---|
| Catalog, search, facets, stock, reviews | `commercewebservices` (`ProductsController`, `CatalogsController`, `StoresController`), `adaptivesearch*`, `solrfacetsearch` (Solr 8.11.2) | Discovery, comparison, availability by store |
| Cart, entries, delivery modes, vouchers, promotions, payment | `CartsController`, `CartEntriesController`, `CartDeliveryModesController`, `CartPromotionsController`, `VouchersController`, `CartPaymentsController`, `SaveCartController` | Build and adjust carts, apply coupons, explain promotions |
| Orders, returns, invoices | `OrdersController`, `OrderReturnsController`, `InvoiceController`, `consignmenttrackingocc` | Order status, "where is my parcel", returns |
| B2B: quotes, approvals, budgets, cost centres, replenishment, org | `b2bocc` (`QuoteController`, `OrderApprovalsController`, `BudgetManagementController`, `B2BCostCentersController`, `ReplenishmentOrderController`, `OrgUnitsController`), `b2bapprovalprocess` | Procurement agent: requisition → quote → approval → reorder |
| Saved order forms / quick order | `savedorderformsocc` | "Reorder my usual drill bits" |
| Punchout | `b2bpunchoutocc` | Agent inside customers' procurement systems |
| Configurable products & bundles | `sapproductconfigocc`, `configurablebundleocc`, `textfieldconfiguratortemplateocc` | Guided configuration via dialogue |
| Customer service | `customerticketingocc`, `assistedservice*` (ASM) | Ticket creation, hand-off to human agent |
| Interests & notifications | `customerinterestsocc`, `stocknotification*`, `notificationocc` | Watches and back-in-stock alerts |
| Personalisation | `personalization*`, `profileservices`, `merchandising*` | Segment-aware recommendations |
| Coupons | `customercouponocc`, `couponwebservices` | Coupon discovery and application |
| Events / integration | `webhookservices`, `eventtracking*`, `outboundsync`, `odata2webservices`, `apiregistryservices`, `kymaintegrationservices` | Proactive triggers, BTP/Kyma integration |

**Conclusion:** about 90% of agent tools map 1:1 onto existing OCC endpoints. Custom backend work is limited to agent-optimised read models, an action audit trail, delegated-consent handling and semantic search.

## 3. Target architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│ CHANNELS                                                                 │
│  Spartacus storefront + Agent panel   External AI assistants   Events    │
│  (generative UI components)          (MCP clients)         (webhooks)   │
└───────────────┬───────────────────────────────┬──────────────────┬───────┘
                │ SSE / WebSocket               │ MCP (HTTP)       │
┌───────────────▼───────────────────────────────▼──────────────────▼───────┐
│ AGENT SERVICE (new, Node/TS or Java, deployed on BTP Kyma / k8s)         │
│                                                                          │
│  Orchestrator ── plans, routes, enforces guardrails, confirmation gates  │
│     ├─ Discovery agent       (search, compare, recommend)                │
│     ├─ Product expert agent  (specs, configurators, bundles, reviews)    │
│     ├─ Cart & checkout agent (cart ops, vouchers, delivery, checkout)    │
│     ├─ Order care agent      (status, tracking, returns, tickets)        │
│     └─ B2B procurement agent (quotes, approvals, budgets, reorders)      │
│                                                                          │
│  Tool registry (typed OCC wrappers) · Policy engine · Session memory    │
│  Semantic index (vector store) · Telemetry/evals · MCP server           │
└───────────────┬──────────────────────────────────────────────────────────┘
                │ OCC v2 REST (OAuth2, user token passthrough)
┌───────────────▼──────────────────────────────────────────────────────────┐
│ SAP COMMERCE CLOUD 2211 (this repo)                                      │
│  commercewebservices · b2bocc · *occ addons · Solr · promotion engine    │
│  + NEW: agenticcommerce / agenticcommerceocc (custom extensions)         │
│  + webhookservices → agent service (proactive events)                    │
└──────────────────────────────────────────────────────────────────────────┘
```

### Key design decisions

1. **The agent service sits outside Commerce.** LLM latency, streaming and fast iteration don't belong in the Hybris JVM. Commerce gets only thin, deterministic additions.
2. **Tools are OCC calls, not DB access.** Every agent action goes through the same APIs, validation, promotion engine and B2B approval rules the storefront uses, so there's no duplicate business logic.
3. **The cart is the shared state.** The agent and the Spartacus UI work on the same OCC cart (`/users/{userId}/carts/{cartId}`), so a user can switch between chat and clicks at any point.
4. **Prices, stock and totals are never generated.** The model may only show numbers that come from tool results, and the UI renders them from structured payloads.
5. **Specialist agents behind one orchestrator.** Each specialist gets a small tool set (≤ 15 tools), which improves tool-selection accuracy and lets each one have its own policy tier.

## 4. Tool catalogue (agent ↔ OCC mapping)

Risk tier: **R** = read-only · **W** = reversible write · **C** = commit (money, legal or external effect, so it needs explicit user confirmation).

| Tool | OCC endpoint (`/occ/v2/{baseSiteId}`) | Tier |
|---|---|---|
| `search_products(query, filters, sort, page)` | `GET /products/search?query=…:relevance:category:…` | R |
| `semantic_search(intent, constraints)` | NEW `GET /agent/products/semantic` (§6) | R |
| `get_product(code, fields)` | `GET /products/{code}?fields=FULL` | R |
| `get_product_summary(code)` | NEW `GET /agent/products/{code}/summary` | R |
| `compare_products(codes[])` | NEW `GET /agent/products/compare?codes=` | R |
| `check_stock(code, location?)` | `GET /products/{code}/stock`, `/stock/{storeName}` | R |
| `get_reviews(code)` | `GET /products/{code}/reviews` | R |
| `find_stores(lat,lng)` | `GET /stores` | R |
| `get_or_create_cart()` | `GET/POST /users/{u}/carts` | W |
| `add_to_cart(code, qty)` / `update_entry` / `remove_entry` | `POST/PATCH/DELETE /users/{u}/carts/{c}/entries` | W |
| `apply_voucher(code)` / `remove_voucher` | `POST/DELETE /users/{u}/carts/{c}/vouchers` | W |
| `list_coupons()` | `GET /users/{u}/customercoupons` | R |
| `set_delivery_address` / `set_delivery_mode` | `PUT /users/{u}/carts/{c}/addresses/delivery`, `/deliverymode` | W |
| `explain_promotions()` | `GET /users/{u}/carts/{c}/promotions` | R |
| `save_cart(name)` | `PATCH /users/{u}/carts/{c}/save` | W |
| `place_order()` | `POST /users/{u}/orders?cartId=` | **C** |
| `list_orders` / `get_order` | `GET /users/{u}/orders`, `/orders/{code}` | R |
| `track_consignment` | consignment tracking OCC | R |
| `create_return(order, entries)` | `POST /users/{u}/orderReturns` | **C** |
| `create_ticket(subject, msg)` | `POST /users/{u}/tickets` | W |
| `watch_product(code)` | `POST /users/{u}/productinterests` | W |
| `configure_product(...)` | `sapproductconfigocc` / `configurablebundleocc` | W |
| **B2B** `request_quote(cartId)` | `POST /users/{u}/quotes` | W |
| **B2B** `quote_action(code, SUBMIT/ACCEPT…)` | `POST /users/{u}/quotes/{q}/action` | **C** for ACCEPT |
| **B2B** `list_pending_approvals` / `approve(code, comment)` | `GET/POST /users/{u}/orderapprovals` | **C** |
| **B2B** `check_budget` / `list_cost_centers` | `BudgetManagementController`, `B2BCostCentersController` | R |
| **B2B** `reorder(orderCode)` | `POST /users/{u}/cartFromOrder` (b2bocc) | W |
| **B2B** `schedule_replenishment(...)` | `POST /users/{u}/replenishmentOrders` | **C** |
| **B2B** `load_order_form(id)` | `savedorderformsocc` | R |
| `handoff_to_human()` | ASM session or ticket + transcript | W |

Each tool definition holds a JSON schema, an OCC `fields=` projection (to keep token payloads small), its tier, and per-site enablement (B2B tools only on `powertools-spa`).

**As built (2026-12-02).** 51 tools: 31 shared, 4 B2C-only (`src/tools/b2c`), 16 B2B-only (`src/tools/b2b`); the [README](README.md#what-the-assistant-can-do) lists them. Differences from the table:
- `semantic_search`, `get_product_details` and `compare_products` run in the agent service against standard OCC; the planned `/agent/products/...` endpoints weren't needed (§6.2).
- Checkout is a trio: `get_checkout_options`, `set_checkout_details` (saved address and card in B2C; cost centre, PO and unit address in B2B) and `place_order` (C).
- Added: `cancel_order` (C), `track_order`, ticket reading and replies, `get_store_info` (store policies from the FAQ and Terms pages), back-in-stock watches, saved-cart restore, quote comments and cancellation, replenishment listing and cancelling, approval detail.
- `check_budget` is `list_budgets`: each cost centre's current budget, what's been booked against it in the period and what's left, from `GET /agent/budgets` (§6.2), computed as the approval process does.
- Not built: `explain_promotions` (the cart result carries applied and potential promotions), `configure_product` and `load_order_form` (saved order forms).

## 5. Identity, delegation and guardrails

**Authentication**
- Anonymous users get an anonymous OCC cart (`users/anonymous/carts/{guid}`), and the agent only uses R/W tools. On login the cart is merged with the standard `oldCartId` flow.
- For signed-in users, the Spartacus access token is forwarded to the agent service over the session channel. The agent calls OCC **as the user**, so OCC authorisation, B2B unit permissions and approval thresholds all apply unchanged.
- External MCP clients use the OAuth2 authorization-code flow against the Commerce authorization server, with a new `agent_mcp` OAuth client (`OAuthClientDetails` ImpEx) and narrower scopes. Refresh tokens are short-lived and revocable from My Account.
- The agent never sees or stores card data. Checkout uses the existing payment flow (currently the SOP/HOP mock via `acceleratorservices.payment.sopmock.enabled=true` in `local.properties`; PSP tokenisation in prod).

**Guardrails (policy engine in the agent service)**
| Rule | Enforcement |
|---|---|
| C-tier tools need explicit confirmation | Orchestrator emits a `confirm_action` UI card with the backend-computed totals, and the tool runs only when the confirmation token comes back from the user's client |
| No hallucinated numbers | Response validator: every price, stock figure or date in the text must match a value from tool results in this turn; otherwise the agent regenerates or renders a structured card instead |
| Quantity / value limits | Per-site caps (e.g. max 20 units/line, max €5k basket unconfirmed in B2C); B2B relies on `b2bapprovalprocess` thresholds |
| Prompt injection from content | Product descriptions, reviews and ticket text are wrapped as untrusted data and can't trigger C-tier tools |
| Idempotency | `place_order` and `create_return` carry an idempotency key stored in `AgentActionAudit`, so a duplicate submit returns the original result |
| Rate limits | Per user and per MCP client on the agent service and the API gateway |
| Consent | The agent respects `ConsentsController` state; personalisation tools are disabled without consent |
| Network exposure | Agent services listen on 127.0.0.1 by default (`HOST`), optionally HTTPS (`TLS_CERT_FILE`); behind a proxy, `AGENT_TRUST_PROXY` makes rate limits per real client. Webhook credentials are accepted only over HTTPS or from Commerce on the same machine. Skipping certificate checks on Commerce calls is refused unless Commerce is local (`OCC_CA_FILE` trusts a private CA instead). `/healthz` shows model and site only locally or with `AGENT_HEALTH_TOKEN`. Commerce can bind to 127.0.0.1 (`tomcat.listen.address`) |

## 6. Backend additions (custom extensions)

Create two extensions with `ant extgen`: `agenticcommerce` (core + facades) and `agenticcommerceocc` (an OCC extension that uses the `commercewebservices` extension point, like `b2bocc`). Add both to `localextensions.xml`.

### 6.1 Data model (`agenticcommerce-items.xml`)

```xml
<itemtype code="AgentSession" autocreate="true" generate="true">
  <deployment table="agentsessions" typecode="25001"/>
  <attributes>
    <attribute qualifier="sessionId" type="java.lang.String"><persistence type="property"/><modifiers unique="true" optional="false"/></attribute>
    <attribute qualifier="user" type="User"><persistence type="property"/></attribute>
    <attribute qualifier="site" type="BaseSite"><persistence type="property"/></attribute>
    <attribute qualifier="channel" type="AgentChannel"><persistence type="property"/></attribute> <!-- STOREFRONT, MCP, PROACTIVE -->
    <attribute qualifier="clientId" type="java.lang.String"><persistence type="property"/></attribute>
  </attributes>
</itemtype>

<itemtype code="AgentActionAudit" autocreate="true" generate="true">
  <deployment table="agentactionaudit" typecode="25002"/>
  <attributes>
    <attribute qualifier="session" type="AgentSession"><persistence type="property"/></attribute>
    <attribute qualifier="tool" type="java.lang.String"><persistence type="property"/></attribute>
    <attribute qualifier="tier" type="AgentRiskTier"><persistence type="property"/></attribute>
    <attribute qualifier="idempotencyKey" type="java.lang.String"><persistence type="property"/></attribute>
    <attribute qualifier="confirmedByUser" type="java.lang.Boolean"><persistence type="property"/></attribute>
    <attribute qualifier="targetCode" type="java.lang.String"><persistence type="property"/></attribute> <!-- order/cart/quote code -->
    <attribute qualifier="outcome" type="java.lang.String"><persistence type="property"/></attribute>
  </attributes>
</itemtype>
```

Also add an `AbstractOrder.agentSession` attribute so orders placed through the agent can be attributed, reported on in Backoffice and audited.

### 6.2 OCC endpoints (`agenticcommerceocc`)

| Endpoint | Purpose |
|---|---|
| `GET /{site}/agent/capabilities` | Tools enabled for this site and user (B2C vs B2B, consent, feature flags). The agent service reads this at session start. |
| `GET /{site}/agent/products/{code}/summary` | Compact, LLM-friendly DTO: name, price, stock status, top 10 classification attributes, variant matrix, bundle/config flags, review score. Roughly 10× smaller than `fields=FULL`. |
| `GET /{site}/agent/products/compare?codes=` | Normalised attribute matrix built from classification features (`ClassificationService`) |
| `GET /{site}/agent/products/semantic?q=&filters=` | Hybrid search: vector top-K from the semantic index → Solr re-query by code list to apply catalog visibility, price, stock and adaptive search rules |
| `POST /{site}/agent/audit` | Agent service writes `AgentActionAudit` rows (trusted client credentials only) |

All endpoints are secured with `@Secured({"ROLE_CUSTOMERGROUP","ROLE_TRUSTED_CLIENT","ROLE_CUSTOMERMANAGERGROUP"})`, matching existing OCC conventions, and use `fields` mapping via `DataMapper`.

**As built.** `agenticcommerceocc` has `GET /{site}/agent/capabilities`, `POST /{site}/agent/audit` and `GET /{site}/agent/budgets`. Budgets: standard OCC gives buyers only budget limits (spending is admin-only), so this endpoint reports each visible cost centre's current budgets, what's booked against it in their period (`B2BCostCenterService#getTotalCost`) and what's left, exactly as `DefaultB2BBudgetExceededEvaluationStrategy` counts it. The interface (`AgentBudgetStatusService`) is in `agenticcommerce`, its B2B implementation in `agenticcommerceb2b`, so the shared extensions don't depend on B2B. Summaries and comparisons are built in the agent service from standard `GET /products/{code}` calls with `fields=` projections, and semantic search runs against the external index (§6.3), so the other three endpoints weren't needed.

### 6.3 Semantic search

The bundled Solr is **8.11.2** (`solrserver.solr.server.version`), which has no dense-vector field type (added in Solr 9). The options are:

- **A (recommended for v1): external vector store.** A `ProductEmbeddingExportJob` cronjob (or `outboundsync` to Kyma) exports product text (name, description, classification features, category path) per catalog version after sync. The agent service embeds it into a vector store (pgvector or OpenSearch) and returns product codes. Solr stays authoritative for visibility, price and stock filtering, so hybrid results are always re-validated against Commerce.
- **B (later): upgrade to Solr 9.x**, once the Commerce patch level supports it, and add a `DenseVectorField` to the Solr index config. This removes the external store.

Adaptive Search boost rules and personalisation segments continue to apply because the final ranking query goes through Solr.

**As built (option A).** The index is Chroma (Docker, `agentic-chroma`), filled by `npm run index` from OCC per site and embedded locally with `all-MiniLM-L6-v2`; prices and stock are re-read live from OCC. Accessories and supplies whose text mentions a product type used to outrank it ("film my kids' football games" found blank video tapes), so the agent now names the store's own categories for a request (`semantic_search(query, categories)`, the list loaded from the index at startup) and products in them rank first. Relevance A/B, LLM-judged nDCG@10 on 22 requests per site: electronics 0.673 → 0.864 (+0.19, 95% CI [0.08, 0.33]), powertools 0.737 → 0.830 (+0.09, [0.02, 0.20]). Matching category names by embedding similarity was tried first and dropped: the small model can't tell "Webcams" from "Digital Compacts".

Phase 5c evaluated option B (see [docs/solr9-evaluation.md](docs/solr9-evaluation.md)). Decision: stay on option A. Do the Solr 9 migration together with the next Commerce patch upgrade (Solr 9 needs 2211.16 or later; this install is 2211.15). Move vectors into Solr only if a re-run of the relevance A/B shows no loss against Chroma.

### 6.4 Proactive events

Use `webhookservices` to POST events to the agent service. Each one triggers a short agent run whose output goes through the existing notification channels (`notificationservices`, email or site message), never an autonomous C-tier action:

| Event | Agent behaviour |
|---|---|
| `StockNotification` / product back in stock | "The X you watched is back. Want me to add it to your cart?" |
| `OrderApprovalRequired` (B2B) | Summarise the order, budget impact and cost centre for the approver, who gets one-tap approve/reject (C-tier confirmation) |
| Consignment delayed | Explain the delay and offer alternatives or a ticket |
| Cart idle > N hours (cronjob) | Offer saved-cart reminders and applicable coupons from `customercoupon` |

**As built.** `webhookservices` POSTs Order, StockLevel and Cart changes (`agent-webhooks.impex`) to `/api/events/{order|stock|cart}` with a Basic credential. The agent service turns them into template messages in a per-user, encrypted inbox, shown in the panel (launcher badge and Messages strip): order waiting for approval, approved, rejected, cancelled, completed; a watched product back in stock (retried for a day if Commerce can't be reached); a cart idle for `AGENT_IDLE_CART_HOURS`. Approvers' pending approvals are read with their own token when they open the panel. Email stays with Commerce's own processes (Mailpit locally); its B2B pending-approval email goes to the buyer only. Not built: consignment-delayed events, and emailing approvers.

## 7. Storefront experience (Spartacus)

**Agent panel:** a new Spartacus feature library `@custom/agent` with a dockable chat panel (`AgentPanelComponent`) registered as a CMS component (`AgentPanelComponent` type plus ImpEx in `spartacussampledata`), so business users can place and configure it from SmartEdit.

**Generative UI:** agent replies are a stream of typed blocks rendered by existing Spartacus components rather than free text:

```json
{ "type": "product_carousel", "codes": ["1934793","1382080"] }
{ "type": "comparison_table", "codes": [...], "attributes": ["resolution","weight"] }
{ "type": "cart_delta", "added": [{"code":"1934793","qty":1}] }
{ "type": "confirm_action", "action": "place_order", "cartId": "…", "token": "…" }
{ "type": "text", "markdown": "…" }
```

Product cards hydrate through `ProductService` with the user's live OCC context, so displayed prices are always the storefront's own.

**State sync:** after any W-tier tool the agent service sends a `cart_changed` event, and Spartacus reloads via `ActiveCartFacade`, so the mini-cart updates in real time. The reverse also holds: UI cart changes are sent to the agent as context.

**Hand-off:** the "Talk to a person" action creates a ticket with the transcript, or starts an ASM session through `assistedservicewebservices`.

**As built.**
- **Panel:** a framework-free `<occ-agent-panel>` web component served by the agent service, mounted in the app shell of each storefront (`akkicsb2c`, `akkicsb2b`) rather than a CMS component. It renders typed UI blocks (product lists, detail, comparison, stores, cart, orders, returns, tickets, quotes, approvals, replenishment, confirmation cards). `heading`, `greeting` and `suggestions` attributes give each store its own welcome (five examples each).
- **Confirmation:** confirmation cards in the panel for chat; for outside assistants, the storefront's **Confirm with your assistant** page (`/agent/confirm/:id`). Both are CMS content pages, as is **My Account › Connected Assistants**.
- **Voice:** browser speech (Web Speech API) in the panel: a mic button, hands-free mode, replies read aloud sentence by sentence. Voice turns ask the agent for short answers. Confirmation stays tap-only: a spoken "yes" while a card is open is answered in the panel, never sent.
- **Store information:** `get_store_info` answers delivery, returns and other policy questions from the FAQ and Terms and Conditions pages, word for word; placeholder sections count as not published. The FAQ holds demo content for both sites.
- **Hand-off:** `handoff_to_human` opens a ticket with the transcript (`customerticketingocc`); there's no ASM session start. Tickets are visible in Backoffice (Customer Support perspective). The storefront's own tickets page (Spartacus customer ticketing) is on hold on `feature/customer-ticketing`.

## 8. Key flows

**B2C guided purchase (electronics-spa)**
1. User: "Mirrorless camera for travel vlogging, under €900."
2. Discovery agent: `semantic_search`, then `compare_products`, then streams a `comparison_table` with three options.
3. User: "Take the second one with a spare battery." Product expert finds compatible accessories via product references (`GET /products/{code}?fields=productReferences`), then `add_to_cart` ×2 and emits a `cart_delta`.
4. Cart agent: `explain_promotions` and `list_coupons`, then applies the best coupon.
5. User: "Check out with my usual address." `set_delivery_address` and `set_delivery_mode` run, then a `confirm_action` card shows the backend totals. After the user taps it, `place_order` runs.

**B2B procurement (powertools-spa)**
1. "Reorder last month's site kit but double the drill bits and get a quote for 500 angle grinders."
2. `list_orders` → `reorder` → `update_entry` → `check_budget(costCenter)`.
3. The 500-unit line goes over the threshold, so the agent splits it out and calls `request_quote` → `quote_action(SUBMIT)` with a comment.
4. The rest of the order is placed after confirmation. `b2bapprovalprocess` routes it to the approver, and the proactive agent sends the approver a summary.

**Post-purchase**
- "Where's my order?": `list_orders` → `track_consignment`.
- "The grinder is faulty": `create_return` (confirmed), or `create_ticket` with the order reference.

## 9. Agent service internals

- **Runtime:** TypeScript with the Claude Agent SDK, or a Messages-API tool-use loop. The Phase 0 service runs on `claude-opus-5-5` with adaptive thinking and `effort: medium` (`ANTHROPIC_MODEL` / `AGENT_EFFORT`). Whether to move specialists or routing to `claude-sonnet-5-5` / `claude-haiku-5-5` should be decided per route from eval results and cost, not up front.
- **Memory:** short-term memory is the conversation plus the current cart snapshot. Long-term memory is only what Commerce already stores (orders, addresses, interests, saved carts), plus opt-in preference notes under consent. No separate PII store.
- **Context hygiene:** OCC `fields=` projections, the `/agent/.../summary` DTO and prompt caching for system prompts and tool schemas.
- **MCP server:** exposes the same tool registry, with tier enforcement. C-tier tools return a confirmation URL to the Commerce-hosted confirm page instead of executing directly.
- **Observability:** OpenTelemetry traces per turn and per tool call, correlated with Commerce request IDs, plus `AgentActionAudit` rows. Dashboards show conversion, tool error rate, confirmation-abandon rate and hallucination-validator rejects.
- **Evals:** a golden conversation set per site, replayed nightly against a staging Commerce instance with seeded `spartacussampledata`. It asserts tool sequences, final cart state and that no unconfirmed C-tier calls ran.

## 10. Configuration and hardening needed in this repo

Before anything beyond local:
- `local.properties` sets `corsfilter.*.allowedOrigins=*`. Restrict this to the storefront and agent-service origins.
- The payment mocks (`sopmock`, `hopmock`) and fraud tolerances (`yacceleratorordermanagement.fraud.*=500000`) are dev-only.
- Add the `agent_service` (client credentials, `ROLE_TRUSTED_CLIENT`) and `agent_mcp` (authorization code) OAuth clients with dedicated scopes.
- Add the new hosts to the CORS allowed headers: `x-agent-session`, `idempotency-key`.

## 11. Phased roadmap

| Phase | Scope | Exit criteria | Status (2026-12-02) |
|---|---|---|---|
| **0 – Spike (2 wks)** | Agent service with R-tier tools only on `electronics-spa`; chat panel; no custom extension | Answers catalog and stock questions with zero invented prices on the eval set | Done |
| **1 – Assisted cart (4 wks)** | W-tier tools, cart sync, generative UI blocks, `agenticcommerce(occ)` summary and compare endpoints, audit | ≥ 90% task success on add-to-cart evals; live mini-cart sync | Done; summary and compare built in the agent service (§6.2) |
| **2 – Checkout & care (4 wks)** | C-tier with confirmation, `place_order`, returns, tickets, ASM hand-off | Zero unconfirmed C-tier executions; idempotency verified | Done; hand-off is a ticket with the transcript, not ASM |
| **3 – B2B procurement (6 wks)** | `powertools-spa`: reorder, quotes, approvals, budgets, order forms, approver notifications | Approver flow end-to-end with `b2bapprovalprocess` | Done (budgets: `list_budgets`), except saved order forms; approvers are notified in the assistant, not by email |
| **4 – Open channel (4 wks)** | MCP server, `agent_mcp` OAuth, per-client rate limits, consent UI in My Account | External assistant completes a purchase with user confirmation | Done (Connected Assistants page, storefront confirm page) |
| **5 – Semantic & proactive** | Vector index (option A), webhook-driven proactive agent, Solr 9 evaluation | Search relevance uplift measured with an A/B test | Done; consignment-delayed events not built |
| **After 5** | Voice, store information from the FAQ, category-aware search, per-store panel welcome | Measured where possible (relevance A/B) | Done; storefront Customer Service tickets page on hold |

## 12. Open questions

1. Hosting: SAP BTP Kyma (aligned with `kymaintegrationservices`) or the existing k8s platform?
2. Should anonymous users get cart-write tools, or should the agent be gated behind login for the first release?
3. Is there a preferred PSP for production? It decides whether the confirm step can use stored payment (`PaymentDetailsController`) or must redirect.
4. B2B: may the agent submit quotes on the buyer's behalf without per-quote confirmation, below a value threshold?
5. Data residency for conversation logs (EU sites `apparel-de`, `apparel-uk`).
