## Development Intelligence (MCP)

Development Intelligence is available as an MCP server for source-derived technical evidence about repositories. Call `list_projects`, then `project_status`, before relying on it. Pass an explicit `ref` (for example `branch:preview`) when the revision matters, state the revision you used, treat candidate or unresolved relationships as candidates, and verify important claims with `get_code_snippet`. It reports evidence only; it does not decide what to build. Tool guide: plugins/development-intelligence/skills/development-intelligence/SKILL.md
