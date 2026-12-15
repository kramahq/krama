---
'@kramahq/runner-hub': minor
'@kramahq/runner-core': patch
'@kramahq/server': patch
---

An agent's by-reference artifact reads go through its stand-in and the hub. A spawn grants the `artifacts` endpoint when the control plane has an address for it; the hub checks the call against its record of the agent, the run and the grant as it does for MCP and events, and the runner sends it as a read that may be repeated.
