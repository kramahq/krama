# @kramahq/runner-link

The link layer of the runner protocol ([ADR-0035](https://github.com/kramahq/krama-docs/blob/main/adr/0035-agents-run-under-runners-that-dial-out.md)):
everything `@kramahq/runner-protocol`'s `PROTOCOL.md` sections 3 to 7 say about sessions, numbering, acknowledgement,
resume, streams, credit and heartbeat, for both ends. It imports only `@kramahq/runner-protocol` and passes every
frame, in and out, through its `checkFrame`.

Transports are pluggable. This package has the interface and an in-memory pipe; the WebSocket transport is separate.

## Ends

```ts
import { LinkServer, RunnerLink, memoryConnector } from '@kramahq/runner-link';

// Control plane
const server = new LinkServer({
  handlers: {
    request: (session, req) => {
      /* req.method: 'bundle.fetch' | 'secret.request' | 'lease.renew' */
    },
    event: (session, evt) => {
      /* evt.event: 'agent.status' | ... */
    },
    stream: (session, stream) => {
      /* an agent's call to the MCP endpoint, event sink or artifacts; check stream.open.binding */
    },
  },
});
server.on('session', ({ session, status }) => {
  /* 'new' | 'resumed' | 'reset' */
});
server.accept(transport, { orgId, runnerId, kind }); // identity from the transport's authentication

// Runner
const link = new RunnerLink({
  connect: memoryConnector((t) => server.accept(t, identity)), // or a WebSocket connector
  runner: { id: 'rnr_…', kind: 'client', version: '1.0.0' },
  capabilities,
  handlers: {
    request: (req) => {
      /* req.method: 'agent.spawn' | 'agent.list' | ... */
    },
    stream: (stream) => {
      /* an A2A request for stream.open.target.agentInstanceId */
    },
  },
});
await link.start();
```

| Runner (`RunnerLink`)                                             | Control plane (`ServerSession`, from `server.session(runnerId)`) |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| `request(method, params, { deadlineMs })`                         | `request(method, params, { deadlineMs })`                        |
| `emit(event, data)`                                               | —                                                                |
| `openStream(endpointSpec)` → OutgoingStream                       | `openStream(agentSpec)` → OutgoingStream                         |
| `close()`                                                         | `close(code, message, reconnect?)`                               |
| events: `session`, `state`, `rejected`, `disconnected`, `stopped` | `LinkServer` events: `session`, `ended`, `rejected`              |

`OutgoingStream`: `write(data)`, `end()`, `abort(code)`, `response` (status, headers, `body`), `done`.
`IncomingStream`: `open` (the checked `http.open`), `body`, `respond(status, headers)`, `write`, `end`,
`abort(code, { dispatched })`, `done`. A `BodyReader` is an async iterable of `Uint8Array` with `text()` and `bytes()`.

A request handler returns the result or throws `ControlFailure` (answered as `err`); anything else is answered
`internal`. A result that fails the gate (a secret value towards a client runner) is answered `secret_values_forbidden`.

## What the link guarantees

- **Order and exactly once.** One sequence per direction per session. A frame is numbered when it enters the queue, held
  until acknowledged, written again after a resume only if it is beyond the other end's position, and dropped on receipt
  if it is a repeat. A skipped number closes with `seq_gap`.
- **Bounded memory, no drops.** At most `maxUnackedFrames` / `maxUnackedBytes` are held. Beyond that the producer's
  promise (`write`, `request`, `emit`) waits; nothing is dropped. A peer that runs past the window is closed with
  `unacked_overflow`.
- **Credit.** `http.data` never exceeds the stream's credit. The receiver grants credit as the application reads the
  body, so a slow reader slows the sender. Sending past credit closes with `flow_control_violation`.
- **Never resend (ADR-0030).** A `replay: never` request is opened at most once in the link's life, across sessions;
  opening it again throws `ReplayRefusedError` unless the other end aborted it with `dispatched: false` or its open was
  never written. A receiver aborts a second one with `duplicate_request`. On a `reset` (or close, or a caller's
  deadline) pending requests and streams fail with `OutcomeUnknownError`; `uncertain: false` only when their frame was
  never written to any connection. Pass persistent `ReplayGuard`s when the ids must outlive the link object.
- **Liveness.** `ping` after `heartbeat.intervalMs` without sending; `heartbeat_timeout` after `heartbeat.timeoutMs`
  without receiving. A `ping` is answered with a `pong` and with an `ack` of the receiver's position, and a sender whose
  frames stay unacknowledged for `ACK_STALL_MS` pings to ask for it, so a lost `ack` never leaves it waiting. The runner reconnects with backoff and resumes; the control plane keeps a session for
  `sessionTtlMs` after a drop, then answers `reset` (`expired`).
- **Handshake.** Version by `negotiateProtocol`, features by `negotiateFeatures`, `reject` with `version_unsupported`,
  `unauthorized` or `runner_kind_not_allowed` (the kind comes from the control plane's records, not from `hello`).

Authorization of streams (`authorizeAgentStream`, `authorizeEndpointStream`, `authorizeRelayStream`) is the
application's: call it in the stream handler and abort with `dispatched: false` when it refuses.

- **Features.** What exists only behind a feature is refused by the link itself when the feature is off: a runner's
  `openStream` to an agent (`relay.agent`) throws `FeatureOffError` and sends nothing, and a control plane that receives
  one aborts it with `not_allowed`, undelivered.
- **A2A.** `classifyA2A` says whether an A2A request may ever be opened again and names it (a send by its message id);
  `rewriteCard` puts the reader's address for an agent in its card. Both ends that open calls to agents use them, so a
  call relayed across two links is one request on both.

## Testing

`createMemoryPipe` (latency, `drop` or `disconnect` per message, an observer of the wire) and `ManualClock` let tests
decide when each frame arrives and each timer fires. The property tests run with `KRAMA_PROPERTY_RUNS` (default 60).

- **Refusals that keep the connection.** A request for a method this end does not know is answered `method_not_found`;
  one for a known method with params that do not fit is answered `invalid_params`. Both take their number. An unknown
  event is ignored.
- **A first window.** When `welcome` sets `initialStreamCredit` to 0 the receiver of a new stream grants one chunk
  (`maxChunkBytes`) at once, so a body can start.

## Conformance

`@kramahq/runner-protocol` publishes a conformance kit (`conformance/v1/`): scripted exchanges in JSON that any
implementation of either end can be played against. This package has the harness, `@kramahq/runner-link/conformance`,
and runs the whole kit against its own `RunnerLink` and `LinkServer` in its tests (frame replay on a manual clock, a few
seconds in all). To run the kit against another implementation, such as a released runner, give `runExchange` a
`SubjectFactory` for it:

```ts
import { exchangeApplies, runExchange, type KitExchange } from '@kramahq/runner-link/conformance';

for (const exchange of kit as KitExchange[])
  if (exchangeApplies(exchange, 'runner'))
    await runExchange(exchange, 'runner', { subject: myRunner });
```

The kit's README describes the file format and what each exchange requires.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`. This package is pre-1.0 and its API can change in any release.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/protocol/runner-link)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
