---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/builder': minor
'@kramahq/sdk': minor
'@kramahq/orchestrator-mcp': patch
---

Add the tool catalogue: one place where an organisation describes the tools (MCP servers) its agents may be given.
A tool is described once and Krama writes the entry each backend reads. Nothing is allowed by being listed: an
administrator allows a tool, which pins its description, hosts and secrets, and a newer description is not used until it
is allowed again. New routes under `/tools`, the Studio change `useTool`, and the table `tool_catalogue`.
