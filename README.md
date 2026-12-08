# Development Intelligence

Development Intelligence is the **evidence layer for software development**: a standalone, project-neutral service that helps people and coding agents understand exact project reality before they decide or change anything.

It turns exact Git revisions and bounded technical observations into one inspectable model of what a project contains, how its parts connect, what changed, and where evidence remains incomplete or uncertain. Search, tracing, architecture, parity, diffing, inspection, synthesis, and visualization are projections over that shared model.

The canonical programmatic surface is **MCP**. The **Development Intelligence Workbench** remains the direct specialist human surface for inspection, diagnostics, and independent verification. Within the wider development system, **AI Systems Control is the canonical integrated owner-facing website** and consumes Development Intelligence as a specialist capability service. All surfaces use the same intrinsic evidence model; none owns separate truth.

Development Intelligence is built first for a solo software owner working with agents across many repositories, with enterprise-grade evidence discipline but without requiring team administration or process governance. It observes and explains; it does not own product intent, write inspected repositories, or become a development methodology.

The [DI Product Vision and Principles](https://docs.google.com/document/d/1BmHkf7Hz2CatjbvMUtui-0BS1V9zVliEgYVNAzYGKAk/edit) and [Product Version Roadmap](https://pyralisholdings.atlassian.net/wiki/spaces/PYPH/pages/4128770) own durable product identity, cross-version vision, and milestone acceptance. [Product direction — revision-bound implementation context](docs/product-direction.md) describes the product shape and technical boundaries recorded by this source revision; [Documentation and Evidence Guide](https://pyralisholdings.atlassian.net/wiki/spaces/PYPH/pages/4030466) explains the authority split. Source code, exact Git revisions, CI, and actual deployment/provider evidence—not the product vision—establish what is implemented or observed. External tools can improve what DI observes, but do not own its graph model, lifecycle, query semantics, storage, or hosting.

## Core rules

- Git/source remains authoritative implementation evidence.
- Git owns source/history; DI derives current understanding from the selected source graph and its evidence.
- No project-specific extractors or required semantic project configuration.
- Generic analyzers may understand languages, frameworks, protocols, and formats.
- Raw names are preserved; naming differences are evidence rather than normalized away.
- Deterministic relationships may be resolved; heuristics remain candidates with evidence/confidence.
- `unresolved` and unavailable observations are legitimate results.
- Some secret-like structured fields are redacted during analysis; other source representations can retain the same literals. Do not assume saved graphs or investigation results redact all source values.
- Runtime and technical-source access is allowlisted, bounded, and read-only.
- Temporary checkouts/caches are disposable compute, not durable state.

See [Product direction](docs/product-direction.md), [Architecture](docs/architecture.md), [Operations](docs/operations.md), [Testing](docs/testing.md), and [ChatGPT publishing](docs/chatgpt-publishing.md).

## Source-state lifecycle

DI builds understanding from a selected source state. Committed and historical graphs identify an exact Git revision; local working graphs identify current files by content fingerprint and record HEAD as context. DI can persist reconstructable graphs for access and retention. Compare selected states directly, including working, Main and Preview.

Current source facts do not require a separate semantic approval history. Existing historical review records are not deleted, and optional caller expectations remain separate from source evidence. The `/.development-intelligence/` checkpoint format remains only for explicit compatibility and migration, not current graph authority.

## Public MCP surface

Workbench/intelligence primitives:

- `list_projects`
- `resolve_revision`
- `project_status`
- `project_overview`
- `query_intelligence`
- `inspect_entity`
- `list_sources`
- `query_source`

Graph/code primitives:

- `scan_graph`
- `search_graph`
- `trace_path`
- `search_code`
- `get_code_snippet`
- `get_graph_schema`
- `get_architecture`
- `check_graph_coverage`
- `get_evidence`
- `diff_graph`
- `analyze_impact`
- `query_parity`
- `compare_interactions`

`investigate`, ordinary `query_intelligence` questions, and the Workbench use the same non-generative language-to-graph filter. Results include source conditions, effects, their requirements, related relationships, coverage, and pagination. Supply a scope or graph filters to refine the same selection. `query_intelligence` with explicit `requiredFacets` evaluates a caller-owned realization expectation.
- `evaluate_parity`

`compare_interactions` compares interaction points and their connected source paths across two selected revisions without a question or contract. The Parity Workbench opens that comparison and `di-local parity --base preview --target working` exposes it locally; `--scope` can narrow interactions by source path or name. An incomplete or matching captured path describes graph evidence; it is not proof that every interaction works or that unconnected code is dead.

There is no separate Parity database, public cache-management API, provider-specific graph query language, or development-methodology API.

`evaluate_parity` accepts a bounded caller-owned **Parity Contract** (expectation overlay E) containing required or forbidden entities and relationships. It evaluates E against canonical W or an explicit graph snapshot and returns `satisfied`, `missing`, `forbidden-present`, or `unproven` for every obligation. E is ephemeral caller input and never becomes source authority.

```json
{
  "project": "owner/repository",
  "contract": {
    "version": 1,
    "name": "Workspace automation parity",
    "relationships": [
      {
        "from": "capability:workspace.manage",
        "kind": "automated-by",
        "to": "mcp:manage_workspace",
        "requirement": "required",
        "rationale": "Agents must be able to perform the same management operation."
      }
    ]
  }
}
```

Use stable IDs returned by `search_graph`, `inspect_entity`, or `query_parity`. Required relationships pass only on resolved evidence. Candidate relationships are hypotheses only and never satisfy proof; unresolved relationships remain explicit uncertainty. Negative Parity conclusions require exhaustive tracked-source coverage for the claim scope, so unsupported as well as partial/skipped/failed coverage prevents DI from claiming that an absent entity or relationship is definitively missing or safely forbidden.

`resolve_revision` converts an authorized historical selector into one immutable Git object ID without building a graph. Dynamic repositories under an authorized GitHub owner support:

- `commit:<full-sha>`
- `branch:<name>`
- `tag:<name>`
- `pr:<number>/head`
- `pr:<number>/base`
- `pr:<number>/result` for merged pull requests

PR head means the proposal, base means the exact target observed by GitHub, and result means the accepted merge result. DI never silently substitutes one for another.

`diff_graph` owns change intelligence. Without `baseRef` it compares the default source state with the selected state. With `baseRef` it compares any two authorized historical selectors under the same current analyzer and reports both resolved identities. Revision distance is irrelevant after resolution; a comparison may span unrelated PRs or hundreds of commits. Semantic diffs compare stable semantic topology rather than source locators/evidence references; evidence/analyzer drift is reported separately.

`analyze_impact` owns revision-aware blast-radius analysis. It resolves two authorized Git revisions, obtains the actual Git changed paths, maps those files into each revision graph, and traces bounded inbound/outbound relationships from the affected entities. This catches implementation-only changes that may leave graph topology unchanged. Coverage, unmapped changed paths, relationship status, and immutable revision identities remain explicit.

## Coverage and negative answers

Coverage is part of the answer, not an internal counter. Eligible source files are classified as `complete`, `partial`, `unsupported`, `skipped`, or `failed` with a reason where appropriate. Search/architecture/parity output carries a coverage summary, and `check_graph_coverage` provides the detailed file-level view.

DI must not turn “analysis failed or was skipped” into “nothing exists.”

## Language intelligence

Development Intelligence provides language-aware structural analysis for TypeScript/JavaScript, C#, Java, and Python, plus format-aware CSS structure. C#, Java, and Python use pinned ast-grep/tree-sitter parsers rather than repository-specific text matching. They contribute stable declaration identities and lexical containment for types, callables, and supported members; overload signatures remain distinct without using line numbers as identity.

Parser recovery is reported as `partial` file coverage with a reason. It is never silently promoted to complete inspection. TypeScript/JavaScript currently has the deepest cross-file layer (imports, re-exports, import-to-definition resolution, and provable calls). C#/Java/Python resolve supported local imports and exact local symbols, but do not claim general cross-file call binding. CSS contributes selectors, declarations, at-rules, custom properties, and nesting context; source-to-selector usage is not inferred. Unity scenes/assets and compiled Java bytecode remain visible boundaries through graph shape and coverage.

`get_graph_schema` discloses the current source-analysis support matrix so agents do not have to guess what a deployed analyzer can prove.

## Human Workbench

Authenticated HTTP deployments expose:

- `GET /` — project chooser
- `GET /workbench?project=<project>[&ref=<authorized-revision-selector>]` — project workspace
- `GET /workbench/data?...` — human Workbench projections
- `POST /workbench/query` — deterministic read-only Workbench query surface
- `POST /workbench/parity` — ephemeral Parity Contract evaluation

Old `GET /graph?project=...` links remain a compatibility entry into Explore/Graph.

The Workbench is a specialist human client of the same Development Intelligence capabilities that MCP and integrated products consume. It remains supported for engine development, diagnostics, deep inspection, and independent verification. Routine integrated owner workflows are expected to move into AI Systems Control as parity is demonstrated. Its primary destinations are:

### Overview

Readable current-state synthesis:

- quick project notes;
- semantic/structural/representation counts;
- coverage/currentness;
- meaningful source-state change;
- important semantic concepts and repository areas;
- connected technical sources.

### Explore

Search the same intelligence and choose the representation that fits the task:

- Summary
- List
- Table
- Graph
- Raw

Graph mode is for relationship-heavy questions; it is not the mandatory navigation model.

### Parity Contracts

Define the entities and relationships a caller expects to be required or forbidden, then evaluate that contract against the selected graph context. Results distinguish satisfied obligations, missing requirements, forbidden observed behavior, and cases that remain unproven because evidence or coverage is incomplete.

Parity Contracts are caller intent, not observed project truth. They remain ephemeral and do not modify A, W, B, source code, or Git history.

### Inspector

Selecting an entity opens a persistent Inspector with:

- Summary / quick notes
- Connections
- Code
- Evidence
- Changes

The Inspector synthesizes graph/evidence records into a human-readable technical description while keeping raw evidence available.

### Query

The Workbench can route deterministic read-only questions across DI capabilities such as overview, search, code, parity, coverage, tracing, changes, and configured technical sources.

Evidence-backed assessment questions render as a human-readable explanation rather than a raw graph payload: overall status, revision and coverage context, capability-realization facets, individual claims with proof counts and evidence locations, and bounded audit findings. The raw assessment remains available as an expandable technical record.

This is not intended to masquerade as an unconstrained language model. Query results remain evidence-backed and inspectable.

### Sources

Sources are first-class operational inputs. Built-in sources include Git and allowlisted runtime observations. Optional configured technical sources may represent read-only databases, logs, metrics, provider APIs, or other technical systems.

Technical-source results remain observations with their own provenance; they do not rewrite source facts.

### Changes

Readable source-state change plus current-analyzer replay between any two authorized historical selectors. The Workbench exposes the resolved immutable SHAs so proposal, base, and accepted PR result are never conflated.

## Technical-source adapters

Projects may optionally configure generic read-only technical sources. The current adapter is a bounded `read-only-http` source that declares only operational access:

- stable source ID / display label;
- type `read-only-http`;
- HTTPS endpoint;
- supported capabilities (`query`, `logs`, `metrics`);
- environment-backed request headers;
- optional timeout.

DI sends bounded GET queries with query/capability/limit parameters. Credentials stay server-side and outside Git. Source adapters do not define project meaning or ontology.

## Public source, private runtime

Repository visibility and service visibility are independent. DI can live in a public source repository while the running Workbench/MCP remains private.

For hosted ChatGPT use, `DEVINT_AUTH_MODE=oauth` provides a native small single-owner OAuth boundary over the same service:

- owner browser authentication with `DEVINT_OWNER_PASSWORD` and the signed Workbench session;
- OAuth protected-resource and authorization-server discovery;
- public-client registration restricted to allowlisted redirect origins;
- authorization code + PKCE S256;
- short-lived MCP bearer tokens plus refresh tokens;
- `DEVINT_SESSION_SECRET` as the deployment-only root for purpose-separated session/OAuth signing;
- optional `DEVINT_AGENT_TOKEN` fallback for trusted non-OAuth clients.

For direct/local use, `DEVINT_AUTH_MODE=private` keeps the simpler owner-session + static agent-bearer model. `bearer` and trusted `proxy` modes remain available for other deployment topologies.

These secrets stay out of Git. OAuth is an access boundary only: it does not enter the graph, checkpoints, project semantics, or source-authority model. See [ChatGPT publishing](docs/chatgpt-publishing.md) for the hosted setup and mixed Development Intelligence + GitHub release acceptance.

## Runtime observation snapshots

Ordinary project/ref queries always address deterministic source-derived W. Canonical `repo-…` graph IDs encode the complete immutable Git SHA and can be reconstructed after process or serverless cache loss. A runtime scan returns an explicit ephemeral `snapshot-…` graph ID; callers must pass that identifier when they want the runtime-overlay snapshot. A previous runtime scan never silently changes subsequent canonical project/ref queries.

`search_graph` and `query_parity` accept either one `query` or up to 20 independent `queries`. Grouped queries load the selected graph once and return one result per term; they are the preferred path for exploratory audits that would otherwise repeat the same graph context many times.

## Local development

To install and use the local Workbench, terminal and MCP interface, including the Windows distribution and graph lifecycle, see [Local Development Intelligence](docs/local-workbench.md).

Requirements:

- Node.js 22.23.4+ (or 23.4+ on Node 23)
- Git

```bash
cp config/projects.example.json config/projects.json
cp .env.example .env
npm ci
npm run build
npm start
```

The sample environment defaults to `private` auth so local development does not require a public OAuth origin. Switch a hosted deployment to `oauth` when connecting ChatGPT.

Workbench: `GET /`

MCP endpoint: `POST /mcp`

Health endpoint: `GET /health`

## Local analysis and compatibility checkpoint utilities

When the Development Intelligence package is available in a project checkout:

```bash
npm run build
node dist/src/graphCli.js analyze --repo-path /path/to/project --project project-id
node dist/src/graphCli.js seal --repo-path /path/to/project --project project-id
node dist/src/graphCli.js check --repo-path /path/to/project --project project-id
```

`analyze` is checkpointless and is the normal repository-side integration. `seal` / `check` retain the deterministic `/.development-intelligence/` format only for explicit compatibility/migration tests; generated files are disposable evidence, never repository-owned semantic authority.

Development Intelligence itself does not commit or merge inspected projects on behalf of callers merely to maintain graph state.

### GitHub Actions analysis gate

The repository publishes a composite action that lets a GitHub repository run checkpointless DI analysis without copying Development Intelligence into that repository. Pin the action to a reviewed full commit SHA:

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: pyralisxc/Development-Intelligence@FULL_COMMIT_SHA
    with:
      project: owner/repository
      mode: analyze
      parity-contract: .development-intelligence/required-parity.json # optional caller-owned gate
```

`mode: analyze` builds and verifies the exact checkout without creating repository-owned semantic authority. When `parity-contract` is supplied, the path is resolved inside that same checkout and the existing parity evaluator runs against the graph already built for analysis. The action fails closed unless every claim is satisfied with qualified, replacement-eligible evidence; malformed, unreadable, escaping, missing, unproven, not-applicable, or forbidden-present claims fail with a JSON receipt. Omitting the input preserves ordinary analysis behavior. `check` / `seal` remain compatibility/self-test modes for the legacy checkpoint format; hosted source understanding comes from the selected source graph.

## Project access configuration

Operational configuration may declare only where DI is allowed to observe:

- repository URL;
- default/allowlisted Git refs;
- process-scoped Git credentials;
- allowlisted runtime origins;
- environment-backed runtime request headers;
- optional read-only technical sources.

For owner-scoped GitHub use, `DEVINT_GITHUB_ALLOWED_OWNERS` authorizes canonical `owner/repository` project identifiers without creating one registry entry per repository. The shared read-only GitHub credential still determines whether a public or private repository can actually be fetched, and dynamic projects inspect only the repository's default `HEAD`. Fixed registry entries remain available when a repository needs explicit refs, runtime origins, headers, or technical sources.

It must not define project-specific semantic ontologies, product intent, source-authority maps, or analyzer branches keyed by project identity.

## Agent plugin

A private Git-installable plugin (usage skill, `AGENTS.md` snippet and MCP connection for Claude Code, Codex and Cursor) lives in `plugins/development-intelligence/`; see its README for install and the smoke test.
