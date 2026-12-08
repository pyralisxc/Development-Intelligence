# Development Intelligence agent plugin (private use)

Bundles a tool-usage skill and the MCP connection for Development Intelligence (DI). It is installed straight from this Git repository and is not published to any marketplace or registry. The skill only explains how to call DI's tools; it defines no workflow or methodology.

Status: manifests and configs follow each vendor's documentation as of 2026-12-08. They have not been exercised against a live DI from every agent; run the smoke test below and correct anything that differs.

## Connection

| Variable | Meaning |
|---|---|
| `DEVINT_URL` | Hosted origin with no trailing slash, e.g. the Preview deployment's origin. |
| `DEVINT_TOKEN` | The deployment's `DEVINT_AGENT_TOKEN` value. Keep it in your shell profile or secret store, never in a repository. |

The server already accepts `DEVINT_AGENT_TOKEN` as a Bearer credential in private and OAuth modes (`src/auth.ts`). No server change is needed. OAuth for non-ChatGPT agents additionally needs `DEVINT_OAUTH_ALLOW_LOOPBACK=1` (see `docs/operations.md`); custom-scheme callbacks are not accepted.

## Install

Claude Code (also VS Code, which reads the Claude plugin format):
```
claude plugin marketplace add pyralisxc/Development-Intelligence#preview
claude plugin install development-intelligence@development-intelligence
```
The plugin's `.mcp.json` reads `DEVINT_URL` and `DEVINT_TOKEN` from the environment Claude Code starts in. Without the plugin: `claude mcp add --transport http di "$DEVINT_URL/mcp" --header "Authorization: Bearer $DEVINT_TOKEN"` (add `--scope user` for every project).

Codex: the repo carries `.agents/plugins/marketplace.json` and a root `plugin.json` plus `mcp.json` in the plugin directory. Fallback that needs no plugin, in `~/.codex/config.toml`:
```toml
[mcp_servers.di]
url = "https://<host>/mcp"
bearer_token_env_var = "DEVINT_TOKEN"
```

Cursor: `.cursor-plugin/` manifests are included but least verified. Fallback in `~/.cursor/mcp.json`:
```json
{ "mcpServers": { "di": { "url": "https://<host>/mcp", "headers": { "Authorization": "Bearer ${env:DEVINT_TOKEN}" } } } }
```

Local stdio on a machine with DI installed: `di-local mcp` (for example `claude mcp add --transport stdio di -- di-local mcp`).

Other agents (Windsurf, Cline, Zed, Antigravity): use their MCP config with the same URL and Authorization header, and paste `AGENTS.snippet.md` into the repository's agent instructions. Cline needs `"type": "streamableHttp"`.

## Smoke test

Pre-check the token without any agent (expect a tool list; no header returns 401):
```
curl -s -X POST "$DEVINT_URL/mcp" -H "Authorization: Bearer $DEVINT_TOKEN" -H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
Then ask the agent: "Use Development Intelligence to list projects, then run project_status on one of them." A tool result, not an auth error, is a pass. Inspect Preview with `ref: branch:preview`.
