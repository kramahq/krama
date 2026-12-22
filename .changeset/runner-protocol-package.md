---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Add the runner protocol (ADR-0035) as its own package, `@kramahq/runner-protocol`, in the `protocol/` zone (ADR-0037): schemas, types, fixtures and a written reference for what travels between a runner and the control plane. It covers the handshake and version negotiation, numbered frames with acknowledgement and resume, flow control, typed control messages (spawn by bundle digest, stop, restart, list, workspace browsing, bundle fetch, secret request, lease renewal), and HTTP streams that reach only an agent by instance id or a named endpoint. `checkFrame` enforces the rules that must not change: no generic execution, no secret value towards a runner on a user's machine, and no stream without a run and an agent instance. The package imports nothing internal, only zod, so a runner can depend on it without the control plane.

`@kramahq/contract` no longer carries the protocol: the `runnerProtocol` namespace was never released from there.
