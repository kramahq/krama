---
'@kramahq/engine': minor
'@kramahq/runner-hub': minor
---

The `RunnerProvisioner` port creates runners on demand for a run: `acquire` returns a lease once the runner has connected, `release` removes it, and `recover` removes what a crashed server left behind. The in-process runner is the `inprocess` adapter (`InProcessProvisioner`). The hub gains `JoinTokens` (a temporary, signed, one-use credential scoped to one organisation, run and runner, replaced by the runner identity of M13.3b), `acceptJoin`, and `whenConnected`. A runner admitted for a run is never given another run's agents, and `RemoteAgentRuntime` has a `beforePlace` hook where a server starts a run's sandbox.
