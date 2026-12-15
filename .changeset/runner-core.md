---
'@kramahq/runner-core': minor
'@kramahq/agent-runtime': minor
---

Add `@kramahq/runner-core` (ADR-0035), the core every runner shares. It starts agents for runs through the agent runtime and gives each agent that may call the control plane a loopback stand-in for the MCP endpoint, the event sink and artifacts. A stand-in serves only the endpoints the spawn granted, takes loopback host names only, and passes on only the headers that cross the runner link, never credentials; the runner, not the agent, says who is calling. Requests go to an `Upstream`: the runner link later, or the server in the same process through `InProcessUpstream`. Events wait in a bounded spool while the control plane is unreachable and are sent in order when it is back; MCP and artifact calls wait for it up to a limit. Every outgoing frame passes through one `publish` function, which sends frames as they are for now. `krama-standin://` references in a spawn are checked against what it grants and replaced with loopback addresses, and a local policy limits backends and workspace folders. The agent runtime now reports the folder its workspaces live in (`workspaceRoot`).
