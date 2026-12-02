# Product direction — revision-bound implementation context

**Documentation authority:** [DI Product Vision and Principles](https://docs.google.com/document/d/1BmHkf7Hz2CatjbvMUtui-0BS1V9zVliEgYVNAzYGKAk/edit) and its [public product-version roadmap](https://pyralisholdings.atlassian.net/wiki/spaces/PYPH/pages/4128770) own durable product vision, intended outcomes, future milestone scope, and acceptance meaning. This Git document records the currently described product interfaces, implementation boundaries and technical improvement context for the source revision that contains it; it is **not a competing product roadmap**. The [documentation and evidence guide](https://pyralisholdings.atlassian.net/wiki/spaces/PYPH/pages/4030466) defines how immutable source, CI and provider observations establish implemented truth.

## Identity

Development Intelligence is the **evidence layer for software development**.

It turns exact Git revisions and bounded technical observations into one inspectable model of what a software project contains, how its parts connect, what changed, what remains uncertain, and whether important representations agree. People use the account-centered Workbench, local CLI and installed computers; agents and integrated products use service and MCP contracts over that same intelligence.

The graph is the internal model, not the product identity. The product outcome is faster, more trustworthy understanding before a person or agent decides or changes anything.

The product works graph-first: source producers build reusable nodes, relationships, values and provenance before questions arrive. Shared language interpretation selects subjects, scope, relationship direction and constraints over that knowledge; graph operations and evidence compose the answer. Do not create routes for particular wording, questions or repositories. Repository-wide orientation is a graph scope, not a separate question system. The local CLI, Workbench, visualization and MCP expose this same understanding for human and agent use.

The roadmap's 0.1.0 experience direction describes a configurable graph-led workspace, one question surface, retained source targets and connected comparisons, account and device settings, and recovery. It is an intended user journey under refinement, not a claim that these features are already implemented by this revision.

## Who it is for

Development Intelligence is built first for a solo software owner working with coding agents across many repositories, languages, revisions, providers, and long-running product histories.

Its quality bar is enterprise-grade evidence discipline—exact revision identity for committed states, explicit content identity for local working files, coverage, bounded credentials, deterministic accepted history, inspectable uncertainty, and reproducible release proof—without making teams, organizational administration, or process governance a prerequisite. Team capability may be added later when it directly improves the solo-owner repository experience; it is not a current product promise.

## Account and graph journey

A DI account retains projects, integration connections, graph definitions and Workbench layout preferences even when a linked computer is offline. Graph name, source, build location, storage location, query service and update policy are separate choices; snapshots are the default and `working` has no special policy meaning. A query service accesses a selected saved graph through an available route to its store; changing that service does not itself rebuild the graph. The user may select local folders or connected repository revisions, and inspect availability before opening a stored graph.

The Workbench is one configurable workspace beneath a top bar for account and global controls and above a compact status and notification rail. A panel is a resizable region whose active tab fills it; workspace tabs can move between panels or form a new region. The intended Workbench owns its tabs and arrangement even when no project or graph is loaded. Projects supply the Graph Library; one primary graph supplies context to the Graph tab and graph-scoped views. Changes and Parity may use another saved snapshot for comparison without replacing the primary. Opening a different graph explicitly replaces the primary. A hosted interactive query session is intended to follow that graph and stop after ten minutes of inactivity without interrupting active work; graph storage and background builds retain separate lifecycles. Graph and file documents that are pinned to a specific source state retain that identity, and changing focus or layout must not silently retarget them. Home is an optional tab. Graph exploration, questions, audit, changes and parity remain views and operations over the same intelligence. This ownership model is product direction; its full behavior and migration are not yet established by this source revision.

The account remembers a computer separately from its connection. In the current implementation, a linked computer explicitly starts its account worker, can pause without unlinking, and can reconnect an active session after an interruption. Availability is checked on request or when an operation needs it, not by an idle connection polling loop. Account and connection controls remain accessible without displacing the workspace. GitHub sign-in should carry the user's GitHub identity forward to repository selection; additional repository authorization is requested only where required.

The local launcher is the starting place for this computer's Workbench, installation and connections. An unsigned-in installation starts locally and selects Main by default. The installed DI version and its Main or Preview software track are separate from the Workbench account to which the computer is linked; choosing a release track does not connect the computer, and only one Workbench connection runs at a time. Connections start manually, can be paused without losing the link, and can be unlinked without deleting local graphs. Preview releases require a developer grant from the Main owner and an explicit link between the person's separately signed-in Main and Preview accounts. Updates must preserve user data, check compatibility and support a safe return to an earlier compatible release. These describe the intended launcher lifecycle; the initial distribution, hosted configuration and full cross-computer acceptance remain in progress.

### Installed account and local continuity: implementation direction

The [product vision](https://docs.google.com/document/d/1BmHkf7Hz2CatjbvMUtui-0BS1V9zVliEgYVNAzYGKAk/edit) owns the intended experience. The current launcher can open the account Workbench when reachable and fall back to a separate local Workbench; local CLI graph operations and linked-computer workers already exist. That fallback does not establish a unified installed account experience, an offline account library, or local availability of an account graph. The following are technical change areas, not completed capabilities or a separate release roadmap:

1. **Installation and entry:** Provide a discoverable Windows/Linux download and launch path from the Workbench, with sensible locations and an installed Workbench that opens before a project, graph or account is selected. Keep installation, sign-in, association and remote connectivity distinct.
2. **Local account representation:** Retain an account-scoped, last-known local project and graph catalog after sign-in. Define local identity, access lifetime, account switching, migration and storage protection without treating cached metadata as a graph copy or a second account authority.
3. **Graph and source availability:** Let people keep selected snapshot generations locally, transfer and validate their identity and usable indexes, manage disk use, and distinguish graph data from source content. Route local graph, file, question and evidence operations to the available local service without requiring the account worker to connect to itself.
4. **Continuity and reconciliation:** Keep active graph, file and question identities stable across network changes. Reconcile local and remote metadata and explicitly published work on reconnection without silently replacing a graph or discarding either side of a conflict. Preserve manual snapshot policy unless another policy is explicitly supported.
5. **Computers and lifecycle:** Present this computer, association, authorization, connectivity and reachability as distinct facts. Define understandable sign-out, local-copy removal, unlink, updates, backup and uninstall effects; deferred server revocation cannot be observed while the device is unreachable.
6. **Acceptance:** Exercise the installed product on Windows and Linux with real account projects and graphs: install and launch empty; sign in; make a graph locally available; disconnect; browse, ask and inspect available evidence; create or inspect local work; reconnect; and verify identity, availability, recovery and preserved work. Include interrupted transfer, access changes, different source states and insufficient storage. Do not infer real offline behavior from a mock or from successful sign-in.

## The job it owns

Development Intelligence helps answer:

- What exists in this exact revision?
- What exists in the current local files, including changes not yet committed?
- How are code, product concepts, routes, APIs, tools, providers, UI representations, and technical evidence connected?
- What changed between accepted, proposed, historical, and working states?
- Where is the evidence complete, partial, unsupported, skipped, failed, candidate, or unresolved?
- Does an explicit caller-owned expectation match observed project reality?
- What source or evidence supports an answer?

It is most valuable when an agent or owner must reason across a repository without silently relying on stale indexes, disconnected search results, undocumented assumptions, or a single visual graph.

## Product shape

Development Intelligence is a standalone evidence service with one canonical intelligence model and multiple clients:

- **MCP / service contracts** — the canonical programmatic integration surface for project, revision, graph, code, architecture, coverage, evidence, change, parity, and assessment intelligence.
- **Workbench** — the account-centered home for projects, connected computers, graph configuration, investigation and visual exploration.
- **AI Systems Control and other integrations** — separate products may consume DI capabilities without owning DI graph/evidence semantics or replacing the DI Workbench.

These surfaces must not create separate truth. Capabilities that ASC or another client presents should come from Development Intelligence contracts rather than reimplementing intelligence logic outside DI. The Workbench is a first-class DI experience alongside CLI and MCP.

Each inspected project remains autonomous:

- Git/source owns implementation truth.
- The project owns product intent and project-specific architecture rules.
- Development Intelligence rebuilds semantic understanding from the exact selected source graph. Historical interpretation is reconstructed by inspecting that historical Git revision, never replayed as authority over today's code.
- Development Intelligence owns its generic graph model, analyzers, evidence discipline, and query contracts.
- Runtime observations, external analyzers, and technical sources may contribute evidence but never become hidden authorities.

## Product principles

1. **Truth before advice.** Establish exact, inspectable technical reality before asking an agent to interpret or change it.
2. **One model, many lenses.** Code, architecture, parity, change, evidence, and visualization remain projections of one intrinsic graph.
3. **Exact history matters.** Current HEAD, a PR proposal, its base, its accepted result, and any historical commit are distinct identities.
4. **Absence requires coverage.** “Not found” is not “does not exist” when inspection was incomplete.
5. **Uncertainty stays visible.** Candidate, unresolved, unavailable, partial, and conflicting evidence are valid outcomes.
6. **Clients share capability contracts.** MCP, the Workbench, AI Systems Control, and future clients must not drift into separate intelligence backends or duplicate DI semantics.
7. **Projects keep their meaning.** Generic analysis may understand technologies and explicit source-adjacent declarations; it may not invent product intent or branch on project identity.
8. **Current truth is reconstructed; history is selected.** DI's present code and semantic understanding comes from the exact inspected graph; Git owns immutable history. Optional review/release records remain separate decisions, not an input to current technical truth. Caches, indexes and checkouts are disposable.
9. **Observation is bounded.** Repository, runtime, and technical-source access is allowlisted, read-only, credential-safe, and explicit.
10. **Complexity must earn permanence.** New persistence, providers, abstractions, team concepts, or workflow controls must improve trustworthy understanding enough to justify their carrying cost.
11. **Exact questions have reproducible answers.** The same normalized query, scope, source revision, analyzer version, and relevant configuration must produce the same conclusion and evidence regardless of agent or date. A changed answer must be attributable to changed source/input or a versioned analyzer improvement. Determinism does not turn heuristics into facts: supported, inferred, candidate, and unknown conclusions remain explicitly distinct.

## What Development Intelligence is not

Development Intelligence is not:

- a code-writing or repository-mutation agent;
- a development methodology, approval system, or autonomous project manager;
- the source of a project's product intent;
- a generic chat interface pretending that unconstrained language-model output is evidence;
- a central graph database that must remain online for accepted intelligence to exist;
- a project-specific ontology service or collection of repository-specific extractors;
- a replacement for GitHub, CI, code review, runtime observability, physical UI testing, or provider acceptance;
- a claim that every meaningful behavior can be inferred from static source.

These are product boundaries, not temporary omissions. Integrations may connect these systems, but Development Intelligence should not absorb their authority.

## Described v2.9.0 production capabilities (verify deployed identity)

The following is this repository document's account of release **v2.9.0** at `https://devint.cardforges.com`, not a fresh provider observation or a claim that all newer Preview capabilities have shipped. Establish current production truth from its actual deployed revision, runtime capability schema and provider checks. This source-revision context describes:

- one schema-v2 intrinsic graph with semantic, structural, and representation layers;
- exact Git revision resolution for commits, branches, tags, and explicit pull-request head/base/result identities;
- accepted/working/candidate graph lifecycle with deterministic Git-owned semantic checkpoints;
- graph search, grouped multi-query search, relationship tracing, exact-revision source search/snippets, architecture, coverage, evidence, change, parity, caller-owned Parity Contract evaluation, and deterministic evidence-backed assessment;
- a human Workbench and modern MCP `2026-07-28` surface over the same intelligence;
- a shared language-to-graph filter through `investigate`, ordinary `query_intelligence` questions and the Workbench; explicit realization expectations retain their assessment projection over the same graph;
- TypeScript/JavaScript, C#, Java, Python, CSS, structured-text, and Unity serialized/configuration analysis at the precision disclosed by `get_graph_schema`;
- optional source-adjacent generic semantic declarations;
- allowlisted runtime observations and generic bounded read-only HTTP technical sources, with provider-neutral normalized external evidence for generic JSON, deployment state, and database schema responses;
- dynamic inspection of authorized GitHub-owner repositories plus explicitly configured projects;
- private owner access, machine bearer access, and hosted OAuth with shared one-time authorization-code state where horizontal scaling requires it;
- stateless reconstruction of canonical source graphs from full immutable Git SHAs, while runtime-overlay snapshots remain ephemeral;
- permanent verification through hermetic cross-language contracts, the packaged-action smoke test, and a pinned CardForge-scale benchmark; additional portfolio replays become release evidence when they are run.

Current boundaries are equally important:

- TypeScript/JavaScript has the deepest cross-file call intelligence; other language analyzers expose narrower, disclosed precision.
- CSS structure is searchable, but component-to-selector usage is not inferred.
- Runtime and configured technical-source observations retain their own provenance and do not rewrite source facts.
- Assessment results and caller-required realization facets are ephemeral projections, not inferred product intent.
- Source-adjacent declarations can state generic current semantics; Development Intelligence does not determine whether those semantics are desirable product intent.
- Arbitrary external analyzers may contribute evidence only after a generic adapter contract exists; no plugin may dictate graph identity or lifecycle.
- The service inspects and explains. It does not write inspected repositories or operate their providers.

For mechanically current details, prefer the deployed `GET /health`, MCP tool schemas, `project_status`, `get_graph_schema`, DI canonical persistence/currentness, `package.json`, source, and CI over prose. Repository-local `.development-intelligence` files are legacy/self-test compatibility artifacts, not the semantic authority for inspected projects.

## Implementation-facing improvement areas

The durable cross-version product vision lives in Google Docs; milestone direction is described by the product roadmap. The following source-authored engineering themes explain the focus of this revision; they are neither an accepted product-version release plan nor proof of implementation. Improve **fidelity, reach, and efficiency of trustworthy project understanding**, rather than accumulate unrelated agent powers.

Relevant technical improvement areas are:

1. **Deeper technical fidelity.** Improve cross-file and cross-language relationships, framework/protocol understanding, evidence quality, ranking, and honest coverage where real repository questions expose gaps.
2. **Stronger temporal intelligence.** Reconstruct and compare distant commits, PR proposals, accepted results, regressions, and architectural evolution on demand without turning those comparisons into a second storage authority.
3. **Better question-to-evidence flow.** Reduce repetitive calls, expose useful neighborhoods and explanations, and help people and agents move from a question to exact evidence without navigating raw graph mechanics.
4. **Broader generic evidence inputs.** Let mature external analyzers, logs, metrics, databases, and provider APIs contribute bounded evidence through stable generic contracts while preserving one graph owner.
5. **Portfolio-grade proof.** Continuously test the product against materially different real repositories, languages, scales, and workflows so generic claims are earned rather than inferred from one flagship project.

The Workbench should remain an excellent specialist intelligence workspace and diagnostic reference, not a second competing control-plane product. MCP/service contracts should increasingly let integrated clients such as AI Systems Control ask fewer, better-scoped questions while preserving explainable evidence.

## Decision filter

A proposed capability belongs in Development Intelligence when it materially improves at least one of:

- fidelity of observed technical reality;
- ability to connect or compare evidence;
- clarity about uncertainty, coverage, provenance, or conflict;
- efficiency with which a person or agent can reach trustworthy understanding;
- portability, reproducibility, or safe operation of that intelligence.

It should be rejected, integrated externally, or kept project-owned when its primary purpose is to:

- decide what a product should mean;
- execute development work rather than inform it;
- impose one methodology or organizational process;
- centralize durable project truth outside Git without a demonstrated necessity;
- add project-specific semantics to the generic service;
- create team/administrative surface that does not improve the solo-owner repository experience;
- hide uncertainty behind a simpler-looking answer.

## Documentation authority

The Google Docs Product Vision and Principles owns DI's durable product identity, cross-version vision and intended non-goals; the product roadmap describes milestone direction. This file is an exact-Git-revision technical context for current described interfaces, implementation design decisions, and constraints. The source and live provider/runtime evidence decide what truly runs at that revision; this document does not grant additional capabilities or override the adopted product vision.

- `README.md` is the concise entry point and usage orientation.
- `docs/architecture.md` owns system design, graph semantics, lifecycle, and technical boundaries.
- `docs/operations.md` owns deployment, configuration, authentication, recovery, and production operation.
- `docs/testing.md` owns durable proof strategy and acceptance surfaces.
- `docs/chatgpt-publishing.md` owns ChatGPT publication and OAuth acceptance.
- `docs/vercel-hosting.md` owns Vercel-specific deployment mechanics.
- `AGENTS.md` owns contributor/agent invariants.
- Source, provider state, generated MCP schemas, deployed health, and Git history establish current implementation and operational fact when prose drifts.

Update the Google Docs product vision when product identity, intended direction or enduring product boundaries change; update the roadmap when milestone acceptance changes. Update this revision-bound document when the implementation's interfaces, verified capabilities, limitations or technical decisions change. Preserve immutable Git/release/provider evidence; do not use either document as a changelog, issue tracker, or substitute for measured runtime truth.
