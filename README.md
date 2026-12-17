# SAP Commerce 2211 customisations

> **What this public copy contains.** Only the code written for this project: the
> `agenticcommerce`, `agenticcommerceb2b`, `agenticcommerceb2c` and `agenticcommerceocc`
> extensions, the `agentic-storefront`, `config/localextensions.xml` and
> `config/local.properties.example`. Code and configuration that come from the SAP Commerce
> distribution under SAP's licence (the B2B accelerator storefront, the Spartacus sample data
> extension, and the default Solr, Tomcat and Orbeon configuration) are not included; they are
> generated or copied from an SAP Commerce 2211 install.

Custom extensions and configuration for the local SAP Commerce Cloud 2211 install
(`electronics-spa` / `powertools-spa`), plus the agentic storefront that runs next to it. The
repository follows the `hybris` folder layout and tracks `bin/custom`, `config` and
`agentic-storefront`; the platform (`bin/modules`, `bin/platform`) comes from the SAP Commerce
distribution, and `data`, `log`, `temp` and `roles` are local.

## Contents

| Path | What it is |
|---|---|
| `bin/custom/agenticcommerce` | Agentic storefront data model: `AgentSession`, `AgentActionAudit`, `AbstractOrder.agentSession`, and the audit service |
| `bin/custom/agenticcommerceocc` | OCC endpoints `GET /{site}/agent/capabilities` and `POST /{site}/agent/audit` (trusted clients only) |
| `bin/custom/spartacussampledata` | Spartacus sample data |
| `bin/custom/yb2bacceleratorstorefront` | B2B accelerator storefront |
| `config/localextensions.xml` | Extensions in the build |
| `config/local.properties.example` | Template for `config/local.properties`, which is git-ignored because it holds secrets |
| `config/solr`, `config/tomcat`, `config/orbeon` | Solr, Tomcat and Orbeon configuration |
| `agentic-storefront/agent-service` | Node/TypeScript shopping agent over OCC: tools, cart support, price guard, evals |
| `agentic-storefront/chat-panel` | `<occ-agent-panel>` web component used by the Spartacus storefront, and a demo page |
| `agentic-storefront/streamlit-chat` | A small Streamlit client |
| `agentic-storefront/DESIGN.md` | Architecture and phased roadmap |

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
