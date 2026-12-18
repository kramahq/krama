---
'@kramahq/gateway': patch
'@kramahq/runner-core': patch
---

A long A2A task that stays quiet for more than five minutes is no longer cut by the HTTP client's default body timeout. The runner's loopback client to its agents and the gateway's client to agents it reaches directly set `bodyTimeout: 0` and an explicit `headersTimeout`; a hung agent is found by the gateway's inactivity timer, the step's deadline and the agent's status.
