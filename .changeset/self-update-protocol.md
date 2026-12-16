---
'@kramahq/runner-protocol': minor
'@kramahq/runner-link': minor
---

Feature `update.policy`: `welcome` carries the runner's version policy (minimum, recommended, channel and mode), the control plane may send `update.available` and a runner reports `runner.update`. A backend in capabilities may carry the provider CLI's name, version and minimum. Schema, fixtures, conformance exchange and PROTOCOL.md updated; the link hands the policy to the runner and takes a hook for the control plane to fill it.
