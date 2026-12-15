---
'@kramahq/agent-runtime': minor
'@kramahq/gateway': minor
'@kramahq/server': patch
'kramahq': patch
---

Split `@kramahq/agents` in two (ADR-0037). `@kramahq/gateway` holds the A2A gateway the server uses to talk to agents: codec, egress policy, card trust, auth and interactions. `@kramahq/agent-runtime` holds what starts and supervises wrapper agents on one machine: the process manager, port allocator, process ledger and orphan reaping, process-tree stop, workspaces, direct launch on Windows, the config builder, backend descriptors and their registry, `krama doctor` checks and the backend scaffold. The agent runtime imports nothing of the control plane, so every runner can use it; it has its own types for agents, spawn requests and backend descriptors, and the server adapts it to the engine's `AgentRuntime` port. Behaviour does not change. `@kramahq/agents` is no longer published; import from the two new packages instead.
