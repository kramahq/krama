# Conformance kit, protocol version 1

A runner can be written in any language. This kit says what its link layer must do, as a set of scripted exchanges in
JSON, and the same kit checks the control plane's end. It complements the JSON Schema (`../schema/v1/`), which says
what a single frame looks like, and the fixtures (`../fixtures/`), which are single frames: the kit is about what
happens _between_ frames. `../PROTOCOL.md` is the text these exchanges illustrate; where they differ, the text is
wrong or the kit is, and either is a bug to report.

The kit is for version 1 and does not change in a way that makes a correct version 1 implementation fail. A new
version gets `conformance/v2/`; this folder is kept as long as the control plane speaks version 1.

## How it is used

An exchange is played against one implementation, the **subject**, in one **role**: it is the runner, or it is the
control plane. The kit plays the other end. A harness:

1. starts the subject (a runner dials a connection the harness holds the other end of; a control plane is handed a
   connection),
2. goes through the steps in order. A step of the kit's end is **sent**. A step of the subject's end is **expected**:
   the next frame the subject sends must match it, or the subject fails the exchange at that step,
3. ends when every step is done and the subject has sent nothing it was not expected to.

An exchange lists the roles it can test in `subjects`. An exchange written for the control plane as subject names the
control plane's frames as expected and the runner's as sent; the exchanges with `--runner` and `--server` in their
names are the two halves of one rule, written once from each side.

## File format

```jsonc
{
  "kit": 1, // the format of this file
  "protocol": 1, // the protocol version it is for
  "id": "resume-in-flight-send", // the file name without .json
  "title": "...",
  "description": "...", // what the exchange shows, in a sentence or two
  "runnerKind": "client", // inprocess | client | hosted: which frames are allowed to the runner
  "subjects": ["runner", "server"], // the roles it can test; [] for a transcript that is not played
  "requires": ["virtualTime"], // what the harness must be able to do (see "Time")
  "wellFormed": false, // set when some frames are deliberately invalid or break the numbering
  "config": { "server": { ... } }, // how the control plane is set up when it is the subject
  "application": { ... }, // what the application at the subject's end answers
  "steps": [ ... ]
}
```

### Steps

Each step has exactly one of `frame`, `raw`, `act` or `do`.

- **A frame** — `{ "from": "runner" | "server", "frame": { ... } }`. `from` is the end that sends it. The frame is a
  complete, valid frame (unless `"invalid": true`) with the same fields the fixtures have. When the kit sends it, it
  is sent as written. When the subject sends it, **every field written must match** and extra fields in what the
  subject sent are ignored (an implementation may add optional fields). Optional keys on the step:
  - `with`: overrides on the expected frame, a map from a dotted path to a value or to a pattern (below). The kit uses
    only the plain values when it sends the frame.
  - `lost`: the frame was sent but never arrived. When the subject sends it, the harness reads it, cuts the connection
    and discards what the subject sends after it on that connection. When the kit would send it, it does not.
  - `required`: for `ack`. A subject's `ack` is optional (acknowledgements are timing), unless the step says
    `required`.
- **Raw text** — `{ "from": "...", "raw": "{not json" }`: the kit sends this text as one message.
- **An act** — `{ "act": "request" | "event" | "openStream" | "nudge", "by": "runner" | "server", ... }`: the
  application at the end `by` does something, and only when that end is the subject. `nudge`: the control plane wants
  the runner now, and answers its held rescue poll with `retry`. `request` has `method` and `params`; `event` has
  `event` and `data`; `openStream` has `open` (the `http.open` fields without `t`, `seq` and `stream`), an optional
  `body` (written as text, then the stream ends unless `"end": false`) and `"result": "refused"` when the
  implementation must refuse to open it (no frame is sent). An act is how the exchange makes the subject send a frame
  of its own accord; the next steps say which frames must follow.
- **A rescue message** (feature `rescue`, PROTOCOL.md section 8.8) — `{ "from": "runner" | "server", "rescue": { ... } }`:
  the runner's poll or the control plane's answer, the JSON bodies of the rescue channel. They are not frames and do
  not travel on the connection. For the runner as subject, the harness is the rescue address: a `runner` step is the
  poll it must make next (matched like a frame), a `server` step is how the kit answers the poll the runner is waiting
  on (`"rescue": null` with `"status"`: an answer with that HTTP status and no body). For the control plane as subject,
  a `runner` step is a poll the kit sends (`"invalid": true` when it must be refused) and a `server` step the answer it
  must give, with `"status"` when that is not 200. A poll the subject makes that no step expects fails the exchange.
- **A do** — `{ "do": "drop" | "advance" | "quiet" | "closed" | "refuse" | "admit" | "dialed", ... }`. `drop`: the
  connection is cut. `advance` with `ms`: time moves on. `quiet` with `ms`: time moves on and the subject must send no
  numbered frame, (a runner) not connect again, and make or answer no rescue poll. `closed`: the subject has closed the
  connection. `refuse`: the runner's attempts to connect fail, as a WebSocket that is blocked (`ws_refused`), until
  `admit`; an exchange that starts with `refuse` refuses the very first attempt. `dialed` with `url`: the runner's last
  attempt went to that address (`null`: its own). A step with `"by"` applies only when that end is the subject.

### Patterns

A value in `with` may be:

| Pattern     | Matches                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `$any`      | any value that is present or not                                                       |
| `$absent`   | no value                                                                               |
| `$positive` | a positive integer (an amount the receiver chooses, such as the credit it grants)      |
| `$id:name`  | any string, the first time; the same string afterwards. Names ids the subject makes up |

`$id:name` is how an exchange refers to a session id or a correlation id that the subject chooses: when the kit later
sends a frame with the same pattern, it sends the string it saw. When the kit sends the frame first, the frame's own
value is what the name stands for.

### What a subject must and may do

- Frames are compared in order. Between two expected frames a subject may send `ack`, `ping` and `pong` frames the
  script does not list (they depend on timing); nothing else.
- A subject must not send a numbered frame the script does not expect, before the next step or after the last.
- Numbered frames have exactly the numbers the script says: they are not a matter of timing.
- The amounts of credit a receiver grants, and the text of messages, are the subject's choice (`$positive`, `$any`).

### Time

Exchanges with `"requires": ["virtualTime"]` depend on heartbeat and acknowledgement timers (seconds). A harness that
cannot move a clock forward by itself may skip them, or give the subject short timings and wait. Every other exchange is
frame replay and needs no time. The kit's timings are written in `welcome` (`heartbeat`, `limits`) so the subject
learns them the normal way.

### The control plane as subject

`config.server` says how it is set up: `protocol` (the range it speaks), `features` (the features it knows),
`identityKind` and `identityRunnerId` (what its records say about the connection when the hello should be refused),
`sessionTtlMs`, and `rescueHoldMs` (how long it holds a rescue poll; default 50 s). Its limits and heartbeat are the ones in the exchange's `welcome`. `application.results` and
`application.streamResponse` say what its application answers to control requests and HTTP streams.

### The runner as subject

The runner is configured from the exchange's first `hello`: its identity, capabilities, protocol range and features.
It must connect when started, send that `hello` first, and, after the connection is cut, connect again by itself and
send a `hello` that resumes the session. When its `hello` offers `rescue` it has a rescue channel: it polls after three
failed attempts in a row, and its connect address, against which a `retry_at` is checked, is
`wss://kit.example/api/v1/runners/connect`. `application` says what its agents answer.

## The exchanges

| Exchange                                           | Plays against         | Needs       | What it checks                                                           |
| -------------------------------------------------- | --------------------- | ----------- | ------------------------------------------------------------------------ |
| `connect-and-spawn`                                | nothing (transcript)  | -           | A spawn by digest (transcript)                                           |
| `error-invalid-params--runner`                     | runner                | -           | A known method with invalid params is answered, not closed               |
| `error-invalid-params--server`                     | control plane         | -           | A known method with invalid params is answered, not closed               |
| `error-unknown-method-and-event--runner`           | runner                | -           | An unknown method is answered, an unknown event is ignored               |
| `error-unknown-method-and-event--server`           | control plane         | -           | An unknown method is answered, an unknown event is ignored               |
| `flow-first-window-when-no-initial-credit--runner` | runner                | -           | A first window is granted when the initial credit is 0                   |
| `flow-first-window-when-no-initial-credit--server` | control plane         | -           | A first window is granted when the initial credit is 0                   |
| `flow-receiver-grants-credit--runner`              | runner                | -           | A receiver grants credit as the application reads                        |
| `flow-receiver-grants-credit--server`              | control plane         | -           | A receiver grants credit as the application reads                        |
| `flow-sender-waits-for-credit--runner`             | runner                | -           | A sender sends no more than its credit                                   |
| `flow-sender-waits-for-credit--server`             | control plane         | -           | A sender sends no more than its credit                                   |
| `flow-violation-closes--runner`                    | runner                | -           | Sending past the credit closes the connection                            |
| `flow-violation-closes--server`                    | control plane         | -           | Sending past the credit closes the connection                            |
| `handshake-features`                               | runner, control plane | -           | Only the features both ends know are turned on                           |
| `handshake-new-session`                            | runner, control plane | -           | A first connection                                                       |
| `handshake-update-policy`                          | runner, control plane | -           | The version policy travels in welcome only when update.policy is on      |
| `handshake-picks-highest-version`                  | runner, control plane | -           | The highest version in both ranges is used                               |
| `handshake-previous-version`                       | runner, control plane | -           | A runner that speaks only the previous version is accepted               |
| `heartbeat-ping-and-timeout--runner`               | runner                | virtualTime | An idle end pings; a silent one is closed                                |
| `heartbeat-ping-and-timeout--server`               | control plane         | virtualTime | An idle end pings; a silent one is closed                                |
| `invalid-ack-for-unsent--runner`                   | runner                | -           | An acknowledgement of a frame never sent closes the connection           |
| `invalid-ack-for-unsent--server`                   | control plane         | -           | An acknowledgement of a frame never sent closes the connection           |
| `invalid-frame-too-large--runner`                  | runner                | -           | A frame larger than maxFrameBytes closes the connection                  |
| `invalid-frame-too-large--server`                  | control plane         | -           | A frame larger than maxFrameBytes closes the connection                  |
| `invalid-invariant-violation--runner`              | runner                | -           | A frame that breaks a security invariant closes the connection           |
| `invalid-invariant-violation--server`              | control plane         | -           | A frame that breaks a security invariant closes the connection           |
| `invalid-not-json--runner`                         | runner                | -           | A frame that is not JSON closes the connection                           |
| `invalid-not-json--server`                         | control plane         | -           | A frame that is not JSON closes the connection                           |
| `invalid-seq-gap--runner`                          | runner                | -           | A skipped sequence number closes the connection                          |
| `invalid-seq-gap--server`                          | control plane         | -           | A skipped sequence number closes the connection                          |
| `invalid-unacked-overflow--runner`                 | runner                | -           | Running past the unacknowledged window closes the connection             |
| `invalid-unacked-overflow--server`                 | control plane         | -           | Running past the unacknowledged window closes the connection             |
| `invalid-unknown-frame-type--runner`               | runner                | -           | A frame of an unknown type closes the connection                         |
| `invalid-unknown-frame-type--server`               | control plane         | -           | A frame of an unknown type closes the connection                         |
| `never-resend-duplicate-aborted--runner`           | runner                | -           | A repeated request is aborted by the receiver                            |
| `never-resend-duplicate-aborted--server`           | control plane         | -           | A repeated request is aborted by the receiver                            |
| `never-resend-refused`                             | control plane         | -           | A request that does something is opened once                             |
| `ping-answered-with-pong-and-ack--runner`          | runner                | -           | A ping is answered with a pong and with an acknowledgement               |
| `ping-answered-with-pong-and-ack--server`          | control plane         | -           | A ping is answered with a pong and with an acknowledgement               |
| `reject-first-frame-not-hello`                     | control plane         | -           | The first frame must be a hello                                          |
| `reject-runner-kind-not-allowed`                   | runner, control plane | -           | A runner is only what the control plane has on record                    |
| `reject-unauthorized`                              | runner, control plane | -           | The runner id must be the one the credential names                       |
| `reject-version-too-new`                           | runner, control plane | -           | A runner above the window is refused                                     |
| `reject-version-too-old`                           | runner, control plane | -           | A runner below the window is refused                                     |
| `relay-agent-call`                                 | runner, control plane | -           | A call to an agent on another runner is one stream to the control plane  |
| `relay-feature-off--runner`                        | runner                | -           | A runner does not open a relayed call without the feature                |
| `relay-feature-off--server`                        | control plane         | -           | A relayed call without the feature is refused, undelivered               |
| `rescue-desk--server`                              | control plane         | virtualTime | A rescue poll is held, answered none, or retry when the runner is wanted |
| `rescue-desk-connect-ends-poll--server`            | control plane         | virtualTime | A held rescue poll ends when the runner is back on its WebSocket         |
| `rescue-feature-negotiated`                        | runner, control plane | -           | The rescue channel is a feature both ends turn on                        |
| `rescue-feature-off--runner`                       | runner                | virtualTime | A runner does not poll a control plane that did not turn rescue on       |
| `rescue-poll-when-blocked--runner`                 | runner                | virtualTime | A refused WebSocket leads to one poll; retry brings the runner back      |
| `rescue-retry-at--runner`                          | runner                | virtualTime | `retry_at` is used only for the service's own origin                     |
| `rescue-unsupported--runner`                       | runner                | virtualTime | A control plane without a rescue address (404) is not polled again       |
| `rescue-wait-then-stop--runner`                    | runner                | virtualTime | `wait` holds off the WebSocket; `stop` ends the link                     |
| `reset-position-lost`                              | control plane         | -           | A position the control plane never reached is a reset                    |
| `reset-restarts-numbering`                         | runner                | -           | After a reset, numbering starts again at 1                               |
| `reset-then-observe`                               | runner, control plane | -           | After a reset the send is not opened again                               |
| `reset-unknown-session`                            | control plane         | -           | A session the control plane does not know is a reset                     |
| `resume-drops-repeats`                             | control plane         | -           | A frame received before is dropped when it comes again                   |
| `resume-in-flight-send`                            | runner, control plane | -           | A resumed session sends again only what the other end did not receive    |
| `stalled-sender-pings--runner`                     | runner                | virtualTime | A sender whose frames are not acknowledged pings                         |
| `stalled-sender-pings--server`                     | control plane         | virtualTime | A sender whose frames are not acknowledged pings                         |

`connect-and-spawn` records the order of a flow that needs a runner core behind the link (a spawn that fetches the
bundle). It is checked against the schema and the numbering rules in this package's tests, and is documentation for
the others.

## Running it

TypeScript, from this repository (`protocol/runner-link`):

```ts
import { exchangeApplies, runExchange, type KitExchange } from '@kramahq/runner-link/conformance';

for (const exchange of kit) {
  if (exchangeApplies(exchange, 'runner')) await runExchange(exchange, 'runner'); // the runner as subject
  if (exchangeApplies(exchange, 'server')) await runExchange(exchange, 'server'); // the control plane as subject
}
```

`runExchange` throws a `ConformanceFailure` naming the exchange and the step. To test another implementation, pass
`{ subject }`: a `SubjectFactory` that, given the exchange's hello and welcome and a way to dial (runner) or accept
(control plane) a connection, wraps your implementation. A released runner is tested the same way.

Another language: read the JSON, play it over your transport, and apply the matching rules above. The harness in
`runner-link/src/conformance.ts` is a few hundred lines and is the reference.

## Adding an exchange

A change to a rule of sections 4 to 8 of `PROTOCOL.md` adds or changes an exchange here, in the same change. Write the
frames from the fixtures, keep each exchange to one rule, and give both roles an exchange when the rule is symmetric.
The tests check that every frame is valid (unless marked), that the numbering holds in the exchanges that claim it, that
the file name is the id, and that this README lists every exchange.
