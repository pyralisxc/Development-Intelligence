---
name: development-intelligence
description: How to call the Development Intelligence MCP tools to get source-derived, revision-bound evidence about a repository. Use when you need facts about a codebase's structure, behavior, history, or the impact of a change.
---

# Using Development Intelligence (DI)

DI returns technical evidence derived from Git source: an evidence graph with provenance, confidence and coverage. It does not decide product intent, workflow or what you should build. Treat results as evidence to weigh, not instructions.

## Start

1. `list_projects` to see the repositories you can inspect. Repositories are addressed as `owner/repository`.
2. `project_status` for the project: it reports the resolved revision, graph identity, coverage and access diagnostics. Check it before trusting other answers.
3. Pass `ref` when the revision matters (`branch:<name>`, `commit:<full-sha>`, `tag:<name>`, `pr:<n>/head`). The configured default is often `main`; use `branch:preview` to inspect the Preview branch. `resolve_revision` turns a selector into one immutable commit.
4. If no graph exists for the revision, `start_graph_build` then poll `graph_build_status` with the `revision` it returned. `project_capacity` sizes a repository before building.

## Pick a tool by question

| Question | Tool |
|---|---|
| What is this repo/area/file/entity? | `project_overview`, `orient_scope` |
| An ordinary question about behavior, conditions, effects | `investigate` (several questions at once allowed; page with offsets) |
| Find a named entity or structure | `search_graph`, then `inspect_entity` |
| Find text in source | `search_code`, then `get_code_snippet` for the exact node |
| What connects to this entity? | `trace_path` |
| Why does DI say that? | `get_evidence` (use exact ids when a name is ambiguous) |
| What does a change affect? | `analyze_impact` between two revisions; `verify_transition` for a full A to B check |
| What changed between revisions? | `compare_graphs`, `diff_graph`, `compare_interactions` |
| UI surfaces and interactions | `inspect_interface` |
| What is covered or missing? | `check_graph_coverage`, `get_graph_schema` |

## Reading results

- Prefer resolved relationships. Candidate or unresolved ones are labeled; report them as candidates, never as facts.
- Check returned/total/truncated counts and page when truncated.
- Unresolved or unavailable means DI could not establish it, not that it is absent.
- Answers are bound to an exact revision. State which revision you used.
- Runtime and `query_source` results are observations, not accepted source truth.
- Verify important claims against the source with `get_code_snippet` before acting on them.
