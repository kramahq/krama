# @kramahq/runner-link

## 0.1.0

### Minor Changes

- 8e93198: Agents on different runners can call each other directly (native delegation across placements). An orchestrator in a hosted sandbox can call coding agents on a person's machine: the caller's runner gives it a loopback address for the other agent, and the control plane relays the call to the runner that holds it.

  - **Protocol:** a new feature, `relay.agent`. A runner may open a stream to an agent of the same run (`target: { kind: 'agent' }`, bound to the calling agent), and a spawn may mark a peer `relay`. The control plane relays only between agents of one run and one organisation that the caller's spawn named as peers. Only the calling agent's runner needs the feature; an older runner can still be called.
  - **Never sent twice:** a relayed send keeps the rule of ADR-0030 across both links. After a reset on either side the calling agent is told the outcome is uncertain and reads the task instead of sending again.
  - **Transcript:** a relayed call is recorded once in the run's transcript, with the calling and the called agent, their runners and the organisation.
  - **Placement:** agents that call each other still share a runner when one can take them all. When none can, they are placed apart and the placement reasons say which calls are relayed; if the caller's runner is too old to ask for the relay, the run is refused as before and the message names the runner to update.
  - **When a runner is away:** a call to an agent whose runner is not connected is refused undelivered, with how long the run still waits for that runner.

- 275884c: A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

  The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.

- 97cec89: Add `@kramahq/runner-link`, the link layer of the runner protocol (ADR-0035) for both ends: a transport interface and an in-memory pipe, the handshake with version and feature negotiation, sessions that resume after a drop or reset, one numbered sequence per direction with cumulative acknowledgement and a bounded unacknowledged window, control requests with deadlines, events, HTTP streams with per-stream credit, heartbeat and close codes. Every frame passes `checkFrame` on the way out and on the way in. A `replay: never` request is never opened twice, and after a reset the caller is told whether its outcome is uncertain.
- 1158b60: The runner protocol is published per version for runners in any language. `@kramahq/runner-protocol` now ships the JSON Schema of every frame (`schema/v1/`, generated from the zod schemas and checked in lint), a conformance kit of scripted exchanges (`conformance/v1/`: handshake and version negotiation, resume and reset, never-resend, flow control, invalid frames and their close codes, heartbeat) and a README for implementers. The compatibility window (the control plane speaks the current and the previous protocol version) is set in one place, `RUNNER_PROTOCOL_VERSIONS_SPOKEN`. `@kramahq/runner-link` adds `@kramahq/runner-link/conformance`, a harness that plays the kit against either end, and runs it in its tests. `PROTOCOL.md` now states the link behaviours of the implementation (a ping is answered with an ack, a stalled sender pings, a known method with invalid params is answered `invalid_params`, a first window is granted when the initial credit is 0) and the compatibility rules.
- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- 64fbe51: Feature `update.policy`: `welcome` carries the runner's version policy (minimum, recommended, channel and mode), the control plane may send `update.available` and a runner reports `runner.update`. A backend in capabilities may carry the provider CLI's name, version and minimum. Schema, fixtures, conformance exchange and PROTOCOL.md updated; the link hands the policy to the runner and takes a hook for the control plane to fill it.

### Patch Changes

- e8a572d: The overlay of a spawn now has an allow-list on top of the deny-list (owner decision, 2026-12-16): `overlayConfigViolations` always refuses the dangerous keys (`command`, `args`, `env`, `cwd`, stdio transports, …) and, when the list is narrower than its default `*`, any key it does not name; `narrowOverlayAllow` combines an organisation's and a runner's lists so the narrowest wins. `PROTOCOL.md` records the decisions on tokens versus binding and on the overlay. The in-memory transport no longer schedules a timer with a negative delay.
- Updated dependencies [8e93198]
- Updated dependencies [71e53d2]
- Updated dependencies [777e088]
- Updated dependencies [8387cff]
- Updated dependencies [14246f0]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [cc5a6a9]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/runner-protocol@0.1.0
