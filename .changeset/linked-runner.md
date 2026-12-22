---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Add `LinkedRunner`: the runner core on one end of the runner link. It answers `agent.spawn` (the bundle is fetched by digest and checked before use; the overlay is checked against the runner's own allow-list and the deny-list), `agent.stop`, `agent.restart`, `agent.list` and `run.release`, forwards A2A streams to the agents it started for the run they name (a refused connection is reported as not dispatched), and sends its agents' MCP calls and events through their stand-ins over the link (`LinkUpstream`). The in-process runner of a local install is one of these over the in-memory transport.
