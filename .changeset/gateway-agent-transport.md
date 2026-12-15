---
'@kramahq/gateway': minor
---

`A2AGateway` takes `transportFor`, the way to reach an agent that runs under a runner (ADR-0035): requests to such an agent go over the runner link instead of a direct connection. Everything else is unchanged for it: the egress checks of the safe fetch (no redirects, the size cap, credentials only for their origin), the codec and the transcript tap.
