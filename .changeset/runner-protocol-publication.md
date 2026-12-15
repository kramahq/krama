---
'@kramahq/runner-protocol': minor
'@kramahq/runner-link': minor
---

The runner protocol is published per version for runners in any language. `@kramahq/runner-protocol` now ships the JSON Schema of every frame (`schema/v1/`, generated from the zod schemas and checked in lint), a conformance kit of scripted exchanges (`conformance/v1/`: handshake and version negotiation, resume and reset, never-resend, flow control, invalid frames and their close codes, heartbeat) and a README for implementers. The compatibility window (the control plane speaks the current and the previous protocol version) is set in one place, `RUNNER_PROTOCOL_VERSIONS_SPOKEN`. `@kramahq/runner-link` adds `@kramahq/runner-link/conformance`, a harness that plays the kit against either end, and runs it in its tests. `PROTOCOL.md` now states the link behaviours of the implementation (a ping is answered with an ack, a stalled sender pings, a known method with invalid params is answered `invalid_params`, a first window is granted when the initial credit is 0) and the compatibility rules.
