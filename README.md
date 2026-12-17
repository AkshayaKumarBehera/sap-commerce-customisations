# SAP Commerce 2211 agentic commerce extensions

**SAP Commerce Cloud 2211 extensions and an agentic storefront that lets AI assistants shop and serve customers through SAP Commerce's OCC API**, with every agent action audited and sensitive actions confirmed by the shopper.

Custom extensions and configuration for the local SAP Commerce Cloud 2211 install
(`electronics-spa` / `powertools-spa`), plus the agentic storefront that runs next to it. The
repository follows the `hybris` folder layout and tracks `bin/custom`, `config` and
`agentic-storefront`; the platform (`bin/modules`, `bin/platform`) comes from the SAP Commerce
distribution, and `data`, `log`, `temp` and `roles` are local.

## Contents

| Path | What it is |
|---|---|
| `bin/custom/agenticcommerce` | Agentic storefront data model: `AgentSession`, `AgentActionAudit`, `AbstractOrder.agentSession`, and the audit service |
| `bin/custom/agenticcommerceb2c`, `bin/custom/agenticcommerceb2b` | CMS content for the B2C (`electronics-spa`) and B2B (`powertools-spa`) sites: agent pages, My Account > Connected assistants, FAQ demo content, and B2B agent test users |
| `bin/custom/agenticcommerceocc` | OCC endpoints `GET /{site}/agent/capabilities` and `POST /{site}/agent/audit` (trusted clients only) |
| `config/localextensions.xml` | Extensions in the build |
| `config/local.properties.example` | Template for `config/local.properties`, which is git-ignored because it holds secrets |
| `agentic-storefront/agent-service` | Node/TypeScript shopping agent over OCC: tools, cart support, price guard, evals |
| `agentic-storefront/chat-panel` | `<occ-agent-panel>` web component used by the Spartacus storefront, and a demo page |
| `agentic-storefront/streamlit-chat` | A small Streamlit client |
| `agentic-storefront/DESIGN.md` | Architecture and phased roadmap |

**Not in this public copy:** code and configuration that come from the SAP Commerce distribution under SAP's licence: the B2B accelerator storefront (`yb2bacceleratorstorefront`), the Spartacus sample data extension, and the default Solr, Tomcat and Orbeon configuration. Generate or copy them from your own SAP Commerce 2211 install.

Product summaries and comparisons for the agent come from the standard OCC `/products`
endpoints, so `agenticcommerceocc` adds no product reads of its own. See
`agentic-storefront/README.md` for running the agent service.

## Not tracked

`config/local.properties`, `config/backup`, `config/licence`, keystores (`*.p12`, `*.jks`),
Solr `security.json`, build output (`classes`, `gensrc`), addon files the build copies into
the storefront, and in `agentic-storefront`: `.env`, `*.local.json`, `node_modules`, audit logs,
the Chroma index and eval traces.

## Build

From `bin/platform`, with Java 17:

```bash
. ./setantenv.sh && ant all
```

After adding or changing item types, run `ant updatesystem` with the server stopped.

The optional OAuth client for the agent service's audit calls is in
`bin/custom/agenticcommerce/resources/agenticcommerce/import/optional/agent-service-oauth-client.impex`
and is not imported automatically.

## Related projects

These repositories together make up an agentic commerce suite: a commerce platform, storefronts, an SAP Commerce integration, and AI assistants that shop through governed APIs.

| Repository | What it is |
|---|---|
| [EComProject](https://github.com/AkshayaKumarBehera/EComProject) | Headless, multi-store, multi-country commerce platform (Spring Boot, Angular, PostgreSQL) with REST and GraphQL APIs |
| [sap-commerce-customisations](https://github.com/AkshayaKumarBehera/sap-commerce-customisations) | SAP Commerce 2211 extensions and an agentic storefront service over OCC |
| [akkicsb2c](https://github.com/AkshayaKumarBehera/akkicsb2c) | B2C Composable Storefront (Spartacus 2211) with an AI shopping assistant |
| [akkicsb2b](https://github.com/AkshayaKumarBehera/akkicsb2b) | B2B Composable Storefront (Spartacus 2211) with an AI buying assistant |
| [omniroute-mcp](https://github.com/AkshayaKumarBehera/omniroute-mcp) | TypeScript client, CLI and MCP server for the OmniRoute AI gateway |
| [akkiai-streamlit-chatbot](https://github.com/AkshayaKumarBehera/akkiai-streamlit-chatbot) | Multi-user Streamlit chatbot with persistent Postgres chat history |

## Author

**Akshaya Kumar Behera**, Full Stack and Enterprise Commerce Architect (Java, Angular, SAP Commerce). [GitHub profile](https://github.com/AkshayaKumarBehera)

## License

Released under the [MIT License](LICENSE). Copyright © 2026 Akshaya Kumar Behera.
You may use, copy, modify and distribute the code, as long as the copyright and licence notice are kept.

The SAP Commerce platform itself is not part of this repository and stays under SAP's own licence; you need your own SAP Commerce licence to run it.
