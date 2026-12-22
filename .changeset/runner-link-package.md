---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Add `@kramahq/runner-link`, the link layer of the runner protocol (ADR-0035) for both ends: a transport interface and an in-memory pipe, the handshake with version and feature negotiation, sessions that resume after a drop or reset, one numbered sequence per direction with cumulative acknowledgement and a bounded unacknowledged window, control requests with deadlines, events, HTTP streams with per-stream credit, heartbeat and close codes. Every frame passes `checkFrame` on the way out and on the way in. A `replay: never` request is never opened twice, and after a reset the caller is told whether its outcome is uncertain.
