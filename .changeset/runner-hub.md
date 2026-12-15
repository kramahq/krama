---
'@kramahq/runner-hub': minor
'@kramahq/orchestrator-mcp': patch
'@kramahq/server': minor
---

Add `@kramahq/runner-hub` (ADR-0035): the control plane's end of the runner link. `RunnerHub` keeps the registry of connected runners (organisation, kind, capabilities), serves bundles, and answers agents' MCP calls and events only for an agent it asked that runner to start for that run, adding the run's credential on the server side so no token crosses the link. `RemoteAgentRuntime` is the engine's `AgentRuntime` on runners: it maps a `SpawnSpec` to the protocol's spawn (a bundle by digest, stand-in references for the endpoints and peers, secrets by reference, the overlay checked against the deny-list and the organisation's allow-list) and starts, stops, restarts and lists agents by control requests. Agents have a hub address (`http://<agent instance>.agents.krama.invalid`) that the gateway reaches through the hub's transport; A2A sends, cancels and replies are opened once (named by their message id), reads may be opened again.

The server starts every agent through a runner: an in-process runner connected to the hub over the in-memory link, so a local install exercises the same protocol code as the hosted service. The direct path to the process runtime is gone. Secrets that a caller's external sub-agents need are now bound by reference in its definition instead of passed as values. An orchestrator stopped while its agent was still starting no longer waits for its first turn forever.
