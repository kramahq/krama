---
'@kramahq/engine': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/runner-hub': minor
'@kramahq/server': minor
---

Runs work in every organisation, not only the built-in one. The orchestrator runner, the MCP endpoint and the event collector act through the engine and ports of the organisation of the run they serve (their per-run tokens now name it), the gateway's transcript tap writes to that organisation's transcript, start-up recovery covers every organisation the server holds, and a webhook fires in its schedule's organisation. Agents carry their organisation: `RemoteAgentRuntime` records it on each agent and in the hub's binding, and the agent routes answer only for the caller's organisation. A local install is unchanged. New: the `inProcessOrgs` option gives other organisations a runner on this machine.
