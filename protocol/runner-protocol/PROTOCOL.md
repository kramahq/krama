# Runner protocol, version 1

Status: draft, with ADR-0035 (`proposed`). The schemas in this folder are the normative definition; this text explains
them and states the rules a schema cannot.

## 1. Purpose

A **runner** is a small program that starts, supervises and stops agent processes on one machine. Krama never starts an
agent except through a runner (ADR-0035). A runner connects **out** to the control plane over one connection and
everything between the two travels on it. There are three kinds:

| Kind        | Where it runs                            | Secrets                                                 |
| ----------- | ---------------------------------------- | ------------------------------------------------------- |
| `inprocess` | Inside the server of a local install     | Resolves references itself                              |
| `client`    | On a user's own machine                  | Resolves references itself; values never leave or reach |
| `hosted`    | In a sandbox the service creates per run | Asks the control plane for the values one agent needs   |

The protocol makes six flows independent of where the agent runs:

1. Starting, stopping, restarting and listing agents (the engine's `AgentRuntime` port).
2. A2A requests from the control plane to an agent (the `AgentGateway` port; ADR-0029, ADR-0030).
3. Calls from an agent to the control plane's MCP endpoint (ADR-0011).
4. Events from an agent to the event sink (ADR-0010).
5. Artifact content an agent was given by reference (ADR-0034).
6. Browsing an agent's workspace: tree, file, git status, diff.

**Workspace ids.** A workspace has one id in every message: `shared` for the run's shared workspace
(`runs/<run>/shared` on the runner), or the name of an agent's private directory, its instance id
(`runs/<run>/agents/<id>`). It is the id `workspace.list` gives, the one `workspace.tree`, `workspace.read`,
`workspace.gitStatus` and `workspace.diff` take, and the `workspaceId` of an agent in `agent.spawn`, `agent.restart`,
`agent.list` and `agent.status`. It is never a path, and the runner's disk layout is its own.

It is not a tunnel and not a remote shell. What it cannot express is as much a part of it as what it can (section 9).

Out of scope here: the transport (a WebSocket over TLS, or an in-memory pipe for the in-process runner), how a runner
proves who it is (it does so on the connection request, before the first frame), and the local policy and consent a
runner applies on its own machine.

## 2. Shape

One frame is one JSON object, sent as one text message of the transport. The field `t` names the kind of frame.

| Layer     | Frames                                                                               | Numbered |
| --------- | ------------------------------------------------------------------------------------ | -------- |
| Handshake | `hello`, `welcome`, `reject`                                                         | no       |
| Link      | `ack`, `ping`, `pong`, `close`                                                       | no       |
| Link      | `credit`                                                                             | yes      |
| Control   | `req`, `res`, `err`, `evt` (stream 0)                                                | yes      |
| HTTP      | `http.open`, `http.head`, `http.data`, `http.end`, `http.abort` (stream 1 and above) | yes      |

A **connection** is one transport connection. A **session** is the logical link of one runner; it outlives connections
and is what resume continues. A **stream** is one HTTP exchange inside a session. Stream 0 is the control stream.

Both ends pass every frame through `checkFrame`, on the way out and on the way in, and act only on the frame it
returns. Unknown fields are dropped there and never interpreted.

## 3. Handshake and version negotiation

The runner speaks first.

- `hello` (runner): the versions it can speak (`protocol.min`..`protocol.max`), its id and kind, the version of the
  runner program, its capabilities, the optional features it offers, and, when it wants to continue a session,
  `resume: { sessionId, lastReceivedSeq }`.
- `welcome` (control plane): the version chosen, the features turned on, the organisation and runner id as the control
  plane knows them, the session id and what became of it (`new`, `resumed`, `reset`), the limits of the link and the
  heartbeat timing.
- `reject` (control plane): a code, a message for a person, and for `version_unsupported` the range the control plane
  speaks. The control plane closes the connection after it.

**Capabilities** are what placement reads: operating system and architecture, each backend with whether it is installed
(or `onDemand`: the runner installs its wrapper the first time an agent needs it, and such a backend can be placed there)
and signed in and which ways it can get credentials there (`apiKey`, `cloudCredential`, `subscriptionLogin`), free
labels, capacity, and whether the machine's own policy lets it take unattended runs. They are a statement by the
runner. The runner checks again when asked to spawn, and sends `runner.capabilities` when they change.

**The version policy** (feature `update.policy`): `welcome` then carries `update`: the `channel` (`stable` or `beta`),
the `mode` of the organisation (`auto`, `approve`, `pinned`), the `minimum` and `recommended` runner versions, and
`belowMinimum`. A runner below the minimum stays connected only to update: the control plane gives it no work and
answers its other requests with `forbidden`. The policy names versions, never places. See section 8.6.

**The version** is the highest number in both ranges (`negotiateProtocol`). When the ranges do not meet the control
plane answers `reject` with `version_unsupported` and a message that says which end to update (`versionMismatch`). The
runner does not retry until it has been updated.

**The kind** in `hello` is checked by the control plane against the runner's identity. A runner that is not what its
credential says is refused with `runner_kind_not_allowed`. The control plane uses the kind from its own records, not
from `hello`, when it decides what may be sent (section 9).

## 4. Sequencing, acknowledgement and resume

### 4.1 Numbers

Every numbered frame carries `seq`. Each direction counts on its own, from 1, across all streams, for the life of the
session. There are no gaps. A frame gets its number when it enters the sender's queue, not when it is written to the
transport, so the queue of a disconnected runner (its spool) is already numbered.

A receiver keeps one number per session: the highest `seq` it has received in order. A frame with a lower or equal
number is a repeat and is dropped silently. A frame that skips a number is an error: the receiver closes with
`seq_gap`.

### 4.2 Acknowledgement

`ack { ack: n }` says "I have received everything up to `n`, in order, and will not ask for it again". It is
cumulative, carries no number of its own, and may be lost without harm. A receiver sends one at least every 64 frames
or 250 ms while frames arrive.

An acknowledgement may be lost, and a lost one must not leave a sender waiting for ever. So a **ping is answered with
an ack** as well as a `pong`: the answer says the receiver's position again (once it has received at least one numbered
frame). And a **stalled sender pings**: a sender whose frames have stayed unacknowledged for a while (this
implementation: one second, `ACK_STALL_MS`), with no other reason to ping, sends a `ping` to ask for the position.

A sender keeps every numbered frame until it is acknowledged. It stops sending new frames while it holds
`maxUnackedFrames` frames or `maxUnackedBytes` bytes unacknowledged, and it stops _producing_ them rather than dropping
them: a runner slows the stand-in it serves to its agents; the control plane slows the caller. A peer that runs past
the limits is closed with `unacked_overflow`.

### 4.3 Resume

After a drop the runner connects again and sends `hello` with the session id and the last number it received. The
control plane answers one of:

- `resumed`, with the last number _it_ received. Each end then sends again, in order and with their original numbers,
  every frame after the other's position, and carries on. Streams, requests waiting for a response, credit and the
  agents themselves are untouched. Nothing above the link can tell there was a drop, except that time passed.
- `reset`, with a new session id. The old session is gone on both sides: numbering starts again at 1, every stream of
  the old session is over (as if aborted with `stream_lost`), every request without a response has an unknown outcome,
  and no frame of the old session is sent again. Section 5 says what each end does next.

The control plane resets when it does not know the session, when it kept it for longer than its policy allows, when
either end no longer holds a frame the other needs (`position_lost`), or when it restarted without the session.

A runner whose process restarted may resume only if it kept its queue and positions on disk; otherwise it sends
`hello` without `resume`, and gets a new session. Its agents may well still be running: the control plane finds out
with `agent.list`.

### 4.4 While disconnected

Agents keep working. Their events and calls enter the runner's queue, which is bounded. When it is full the runner
makes the agent wait (an event post is held, then answered `503`; an MCP call is held up to a limit), never drops a
numbered frame, and never renumbers.

## 5. Resume and the never-resend rule

ADR-0030 says a message to an agent is dispatched once; if its fate is unknown it is recorded as uncertain and Krama
follows or reads the task (`SubscribeToTask`, `GetTask`), which observe and never send. The link must not weaken
that, and it does not, because it keeps two things apart:

- **Sending a frame again** is done by the link, within one session, with the same number. The receiver drops what it
  already has. It delivers each frame once. It is not a second request.
- **Opening a request again** is a decision above the link. The protocol makes the opener say, on every `http.open`,
  whether that is ever allowed.

Every `http.open` carries:

- `requestId`: names the logical request. The opener keeps it if it ever opens the same request again.
- `replay`:
  - `never`: the request does something (an A2A message, an A2A cancel or reply, an MCP tool call). It is opened at
    most once, in any session. The receiver remembers the ids it has seen (the runner for the life of the agent
    instance, the control plane for the life of the run) and aborts a second one with `duplicate_request`.
  - `idempotent`: a read (agent card, `GetTask`, `SubscribeToTask`, `ListTasks`, artifact content), or a write the
    receiver de-duplicates itself (an event, which carries its own id). It may be opened again under the same
    `requestId`.

What each case means for a `never` request:

| What happened                            | The request                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Drop, then `resumed`                     | Continues. Missing frames arrive once. Nothing to decide.                                                                                      |
| `http.abort` with `dispatched: false`    | Did not reach the agent or endpoint. Opening it again (a new stream, same `requestId`) is safe. This is ADR-0030's "before anything was sent". |
| `http.abort` without `dispatched: false` | May have been delivered. **Uncertain.** Not opened again.                                                                                      |
| `reset`, or the opener gave up waiting   | **Uncertain.** Not opened again.                                                                                                               |

After an uncertain A2A send the control plane does what ADR-0030 already prescribes, over new streams marked
`idempotent`: `agent.list` to see whether the agent is still there, then `SubscribeToTask` or `GetTask`. The
`reset-then-observe` exchange of the conformance kit shows the sequence.

The runner keeps the same rule on its side of the loopback: once it has written the first byte of a request to an
agent it never makes that request a second time, whatever happens to the local connection. Before the first byte it
may retry, and if it gives up it aborts with `dispatched: false`.

For a call from an agent to the control plane (`mcp`), a `reset` makes the runner answer the agent with an error. The
agent may call again; that is a new request by the agent, with a new `requestId`, recorded as such. The runner does
not repeat it on the agent's behalf. Events are `idempotent`: after a reset the runner opens them again from its
spool under their original `requestId`, and the event sink drops what it already has.

### 5.1 A relayed call

A call from an agent to an agent on another runner (feature `relay.agent`, section 8.5) crosses two links: the
caller's runner to the control plane, and the control plane to the callee's runner. The rule above holds on each, and
the control plane joins them so that it holds for the whole call:

- The caller's runner names an A2A send by its `messageId` (the same id the control plane derives for its own sends to
  that agent), so the same message to the same agent is opened at most once whoever opens it. The control plane opens
  the second hop under an id derived the same way, with `replay` never weaker than what the body says.
- Each end keeps its record of `never` requests as before: the caller's runner what it opened, the control plane what
  it received from that runner and what it opened to the callee's runner, the callee's runner what it received.

| What happened                                                          | What the caller's runner tells the calling agent                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A drop on either link, then `resumed`                                  | Nothing: the call continues.                                                              |
| Refused by the control plane, or the callee's runner is away           | Not delivered (`dispatched: false` on its stream). May be made again.                     |
| The callee's runner aborts with `dispatched: false`                    | The same: the control plane passes `dispatched: false` on.                                |
| `reset` of the callee's link, or its abort without `dispatched: false` | **Uncertain.** The control plane aborts the caller's stream without `dispatched: false`.  |
| `reset` of the caller's link (or the control plane restarted)          | **Uncertain.** The control plane cancels the second hop; the called agent keeps its task. |

An uncertain call is not opened again by the runner, the control plane or the callee's runner. The calling agent is
answered with an error that says so; it finds out with `GetTask` or `SubscribeToTask` through the same stand-in, which
are `idempotent` and are relayed on new streams. If the agent itself sends the same message again, the caller's runner
refuses it before anything leaves (the id was already opened).

### 5.2 A relayed call when one side is away

A run with agents on two runners has a failure the others do not: one runner is away while the other is busy. None
of the cases below sends a message twice, and none fails the run by itself: the run's own rules for an absent runner
(section 7, ADR-0035 "an absent runner") decide the run.

| Case                                              | What the control plane does                                                                                                                                                                                                                                                                      | What the calling agent sees                                                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| The callee's runner is away when the call arrives | Waits a few seconds for it (it may be reconnecting), then aborts with `upstream_unreachable` and `dispatched: false`. The message says how long the run still waits for that runner (its grace period), or that the run is paused because the grace period is over. Nothing is queued for later. | `503` with `retry-after`, outcome `not_delivered`. It may call again; the same message is then a new attempt.      |
| The callee's link drops during the call, resumes  | Nothing: the second hop continues where it stopped.                                                                                                                                                                                                                                              | A slower answer.                                                                                                   |
| The callee's link is reset during the call        | Aborts the caller's stream with `stream_lost`, without `dispatched: false`. Records the call as broken off, delivery unknown.                                                                                                                                                                    | `502`, outcome `uncertain`, or a broken stream if the answer had begun. It reads the task; it does not send again. |
| The callee's runner refuses (`lease_lapsed`, …)   | Passes the code and `dispatched: false` on.                                                                                                                                                                                                                                                      | `503`, outcome `not_delivered`.                                                                                    |
| The caller's link drops during the call, resumes  | Nothing: frames wait in both sessions and arrive once.                                                                                                                                                                                                                                           | A slower answer.                                                                                                   |
| The caller's link is reset during the call        | Cancels the second hop (`canceled`); the called agent keeps its task. Records the call as broken off.                                                                                                                                                                                            | `502`, outcome `uncertain`. The same message is refused by its own runner if it tries again (`409`).               |
| The caller's runner is away, the agent calls      | Nothing reaches it. The runner holds the call for the control plane as it holds an MCP call (up to a minute), then gives up.                                                                                                                                                                     | `503`, outcome `not_delivered`.                                                                                    |
| The control plane restarts                        | Every session is reset (`unknown_session`): calls in flight are lost on both hops, as in the two reset rows. Its own record of who may call whom is rebuilt as it starts the run's agents again; until then a call is refused `binding_invalid`, undelivered.                                    | `502` `uncertain` for the call in flight; `503` `not_delivered` for calls until the agents are known again.        |

The control plane's record of `never` requests is in memory and does not survive its restart. The rule still holds
across one, because each runner keeps its own: the caller's runner does not open a message it opened before, and the
callee's runner aborts a request id it received before.

Control requests follow the same idea without a flag, because each is defined to be safe to ask again: `agent.spawn`
with an instance id that is already running the same digest returns that agent (`alreadyRunning: true`), and with
another digest fails with `conflict`; `agent.stop` and `run.release` succeed when there is nothing left to stop;
everything else reads. After a reset a request without a response is asked again or reconciled with `agent.list`.
`agent.restart` is the exception: after a reset the control plane reads `restarts` from `agent.list` before deciding.

## 6. Flow control

- **Per stream, by credit.** Only `http.data` uses credit. A sender may send `initialStreamCredit` body bytes on a new
  stream, counted before encoding (`httpDataBytes`); each `credit { stream, bytes }` from the receiver adds to that.
  A receiver grants credit as it hands bytes on, not as it receives them, so a slow agent or a slow reader slows the
  sender at the other end. Sending past the credit closes the connection with `flow_control_violation`. `credit` is a
  numbered frame, so credit is never lost in a drop.
- **A first window when the initial credit is 0.** `welcome` may set `initialStreamCredit` to 0. Then no sender could
  send a single body byte, so the receiver of a new stream grants a first window (at least one chunk, `maxChunkBytes`
  in this implementation) as soon as it has accepted the `http.open`, and carries on as above. A stream without a body
  needs none.
- **Per frame.** No frame is larger than `maxFrameBytes` encoded and no `http.data` carries more than `maxChunkBytes`.
  A sender with several active streams takes turns between them, so one large body cannot starve the rest.
- **Per session.** `maxOpenStreams` per end (`too_many_streams` beyond it), and the unacknowledged window of 4.2.
- **Control messages** use no credit. They are small by construction: file and bundle content is read in ranges
  (`offset`, `maxBytes`), paced by the requester.

`http.data` is `utf8` when the chunk is text and ends on a character boundary, otherwise `base64`. Text is preferred
for A2A and MCP bodies: the runner's single publishing function can then mask values in it (ADR-0035, "Data").

## 7. Liveness and leases

**Heartbeat** is about the connection. An end that has sent nothing for `heartbeat.intervalMs` sends `ping`; the other
answers `pong` with the same `nonce`. Any frame counts as a sign of life. An end that has received nothing for
`heartbeat.timeoutMs` treats the connection as lost. The control plane then closes with `heartbeat_timeout` (the
runner may reconnect at once and resume); the runner drops the connection and reconnects with backoff, resuming. A
`ping` is answered with a `pong` and an `ack` (section 4.2).

The interval must be shorter than the shortest idle timeout of any proxy likely to sit between the two (nginx 60 s,
common cloud load balancers 60 to 100 s). This control plane sends `intervalMs` 15 s and `timeoutMs` 45 s
(`DEFAULT_HEARTBEAT` in `@kramahq/runner-link`), and the WebSocket under it pings every 20 s and drops a socket silent
for 60 s, so a quiet link always has traffic well inside a minute.

**Quiet streams.** The heartbeat keeps the connection alive however quiet its streams are; the link never invents body
bytes and has no idle timer of its own on a stream. The HTTP clients at either end of a relayed stream must not add one
either: a body idle timer would cut an A2A task that says nothing for minutes while it works. In this implementation the
runner's loopback client to its agents and the gateway's client to agents it reaches directly set no body timeout
(`LOOPBACK_CLIENT_TIMERS` in `@kramahq/runner-core`, `AGENT_CLIENT_TIMERS` in `@kramahq/gateway`). A hung agent is found
above the HTTP layer: by the caller's own inactivity timer and deadline, and by the agent's status.

**A lease** is about a run. A spawn grants one: `lease.ttlMs`. The runner renews with `lease.renew` (at about a third
of the time) and the control plane answers `held` or `released` per run. Durations are counted by the runner from when
it received the grant, so the two clocks need not agree.

- A lease the runner could not renew in time has **lapsed**. The agents keep their state, but the runner refuses new
  A2A streams for that run with `lease_lapsed` and keeps trying to renew.
- `released` (or `run.release`) means the run is no longer this runner's: it stops the run's agents.

A lease lets the control plane place a run elsewhere without two runners working on it, and lets a machine that slept
for hours find out whether its run is still wanted before it carries on.

## 8. Message catalogue

### 8.1 Control requests, control plane to runner

| Method                | Does                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `agent.spawn`         | Starts an agent from a bundle named by digest, for a run, with this run's overlay. Grants the run's lease. |
| `agent.stop`          | Stops one agent. Not an error when it is already stopped.                                                  |
| `agent.restart`       | Stops and starts one agent from what it was spawned with. The runner fetches secrets again.                |
| `agent.list`          | The runner's agents, all or by run or ids, with their status.                                              |
| `run.release`         | Stops every agent of a run, ends its lease, and keeps or deletes its workspaces.                           |
| `workspace.list`      | The workspaces of a run and the agents in each.                                                            |
| `workspace.tree`      | One directory level.                                                                                       |
| `workspace.read`      | A range of a file, base64.                                                                                 |
| `workspace.gitStatus` | Branch and changed files.                                                                                  |
| `workspace.diff`      | A unified diff against a base.                                                                             |
| `update.available`    | Feature `update.policy`: a newer runner version is wanted (below).                                         |
| `backends.check`      | Feature `backends.check`: look at the machine's backends again and say what was found (below).             |
| `run.snapshot`        | Saves the run's workspaces and its agents' session files as parts (feature `run.snapshot`).                |
| `snapshot.read`       | A range of one part made by `run.snapshot`.                                                                |
| `run.restore`         | Puts parts back into the run's workspaces and session folders; the runner fetches them itself.             |

**A spawn** carries: organisation, run and agent instance id (chosen by the control plane); `bundle` (digest, kind,
which agent inside it, and where it came from, for the consent prompt); the backend the control plane expects; role;
workspace mode and key; the `inputs` (files the run was given, below); an `overlay` (model, system prompt, allowed tools, and a JSON overlay for the wrapper
configuration); the `endpoints` the agent may call; its `peers`; `secrets` as variable name and **reference**; `env`
limited to `KRAMA_*` names; whether the run is `unattended`; optionally `sandbox` (whether to confine the agent to its
run workspace, with the reason; absent means confine); and the lease. A runner of kind `client` confines the agent
whatever `sandbox` says unless its own policy file allows otherwise. The runner reports what it did as `sandbox` of the
agent in its answer.

It does not carry a command, arguments, a working directory, a port or a URL. Where the configuration must name an
address the control plane cannot know, it writes a **stand-in reference**: `krama-standin://endpoint/<name>` for one of
its own endpoints, `krama-standin://agent/<agent instance id>` for another agent of the run. The runner replaces each
with the loopback address it serves. A reference to something the same spawn does not grant is refused.

**Peers.** A peer on the same runner is reached on loopback, directly. A peer the control plane placed on another
runner is marked `relay: true` (feature `relay.agent`): the runner gives the agent a loopback stand-in for that peer
and forwards what the stand-in receives as a stream to the control plane (section 8.5). The address in the agent's
configuration is the stand-in's either way, and stays the same when the peer is restarted or its runner reconnects.
The control plane sends a `relay` peer only to a runner that has turned the feature on.

**What an overlay may set** (owner decision, 2026-12-16; `overlay.ts`). The deny-list of dangerous keys (`command`,
`args`, `env`, `cwd`, stdio transports and the other keys of `CONFIG_EXEC_KEYS`) is always enforced, by `checkFrame` and
by both ends before they act. On top of it an allow-list names the configuration keys an overlay may set, as dotted
paths (`events`, `subAgents`, `mcp.krama`); its default is `*`, everything not denied, and `*` never overrides the
deny-list. An organisation's policy and a runner's local policy may each narrow it, and the narrowest wins
(`narrowOverlayAllow`): the control plane checks its list before it sends a spawn, the runner checks its own on receipt
and answers `policy_denied`.

**Inputs.** A run may have attached files (ADR-0034). They are artifacts, named by reference: each `inputs` entry gives the
artifact id, the file name the control plane settled (one path segment, never `manifest.json`), media type, size and
sha256. For a `shared` workspace the runner, before it starts the agent, fetches each file through the `artifacts`
endpoint (`GET /api/v1/artifacts/{id}/content`, no ticket: the stream's binding says which run is asking, and the
control plane serves only the attachments of that run) and places it at `inputs/<name>` in the run's shared workspace.
Rules: the bytes must match `size` and `sha256` or nothing is kept; a file already there with the right size is left
alone (repeating a spawn is harmless, which recovery
relies on); a file is written to a temporary name, made read-only and renamed into place; a name that is not one safe
path segment on that machine is refused; the runner then writes `inputs/manifest.json` (`{ "attachments": [...] }`,
each with `id`, `name`, `mediaType`, `size`, `sha256`, `path`). A spawn that has `inputs` must grant `artifacts`. This is the feature `spawn.inputs`: the control plane sends `inputs`
only to a runner that offered it in `hello`, and otherwise refuses to start an agent for a run that has attached files.
There is no separate message for them in this version, so a file attached after the agents started reaches the
workspace with the next spawn.

**An agent's own files** (feature `bundle.files`). An agent's configuration may name an instructions file and skill
folders (`workspace.instructions` and `workspace.skills`, or the same two in `memory`, the block's old name). The bundle of such an agent carries them: `baseConfig.files`, each with
`path`, `data` (base64) and, for a script, `executable`. The configuration in the bundle names them under
`./agent-files/`, and the runner writes them there, next to the configuration, at every start. Rules, checked by the
runner before it writes anything:

- A path is relative, with forward slashes, at most 1024 characters. No part of it is empty, `.`, `..` or longer than 255
  characters, ends in a dot or a space, holds a control character or one of `\ : * ? " < > |`, or is a name Windows keeps
  for a device (`con`, `prn`, `aux`, `nul`, `conin$`, `conout$`, `com0` to `com9`, `lpt0` to `lpt9`, `com` or
  `lpt` with a superscript 1, 2 or 3, also with an extension).
- An agent brings at most 1000 files and 8 MiB, and no two names that differ only in upper and lower
  case, also not a file and a folder.

The files are part of the bundle's bytes, so the digest covers them and a changed instruction asks for approval again. For
the same reason a spawn's overlay may not set `workspace` or `memory`. The control plane sends only files from inside the agent's source.
It does not start an agent that has files on a runner that has not turned the feature on. A runner of kind `client` or
`hosted` does not start an agent whose configuration names a file that did not come with it, or whose `workspace` block
holds anything but instructions and skill folders: a folder to work in, a block kept in another file or a skill to fetch
from a repository is not in the bundle, so nobody approved it. Examples are in
`fixtures/agent-files`.

Spawn errors a control plane must expect: `consent_required` (the digest is not approved on that machine; the error carries `digest` and `consent`: the
short code, the bundle's name and source and what it asks for, to show a person; retry after `consent.updated`), `policy_denied` (the machine's policy forbids the backend, folder or MCP server),
`backend_unavailable`, `backend_signed_out`, `capacity_exhausted`, `bundle_unavailable`, `digest_mismatch`, `conflict`.

**`update.available`** (feature `update.policy`): a newer runner version is wanted. Params: `version`, `channel` and
`reason` (`minimum`, `recommended`, `approved`). The control plane names a version and nothing else. The runner builds the
address of the release itself from a fixed release host, downloads the signed manifest of that version and checks its
signature against a key built into the runner (a key the control plane does not hold), the SHA-256 of the file for its
platform, that the version is newer than its own (a runner never goes back, except the launcher's rollback), and that
the channel matches. It answers at once: `accepted` (it will fetch, stop taking new runs, let active runs finish within
a window and restart), `current` (already that version or newer) or `declined` (with `detail`: for example the signature
did not verify). It reports progress with `runner.update`.

**`backends.check`** (feature `backends.check`): the runner looks at its backends again (all, or those named in `backends`)
and answers with each as in its capabilities, with `checks` (what was looked at, each `ok`, `problem`, `pending` or
`unknown`, with what a person can do) and `checkedAt`; it then sends `runner.capabilities`. The control plane names
backends the runner knows and nothing else: which programs are asked, and how, is the runner's own knowledge, so this
is not a way to run something. With `install` the wrapper of each named backend is put in place now and not at first
use; a runner on a person's machine answers that with `forbidden`, because there it is the machine's owner who decides
what is added to it, by approving an agent that needs it. A check says whether a key or a login is there; it never says
its value, and a path under the home directory is written with `$HOME`. A backend can also come with `models`: what its
provider lists for the account agents run with on that machine, or why it lists none. The runner asks when it first
looks and now and then after that; with `models` in the request it asks again now. An older runner ignores that and
answers without a list.

**Snapshots.** A run that waits a long time for a person may be hibernated: its sandbox is released and the run is
put back in a new one when it carries on (ADR-0035). This is the feature `run.snapshot`. A runner offers it only where the
control plane may hold those files: a hosted sandbox, never a runner on a person's own machine.

- `run.snapshot { runId, snapshotId, sessions, maxBytes }` makes one **part** for each workspace of the run
  (`workspace.shared`, `workspace.<agent directory>`) and, for the agents named in `sessions`, one for the session
  files of each backend (`session.backend.<backend>`, files under the home directory) and of each agent
  (`session.agent.<agent>`, files under the agent's own directory). Which folders hold a backend's session files is in
  the runner's own backend descriptors (`sessionState.paths`); the request names agents and nothing else. The run's
  agents must be stopped first, or the answer is `conflict`. The attached files under `inputs/` are left out: they are
  placed again from the artifacts when an agent is started. `too_large` when the parts would pass `maxBytes`.
- A part is an archive that only a runner writes and reads; the control plane stores its bytes under its `sha256` and
  never looks inside. `snapshot.read` returns it in ranges; the control plane checks the size and hash of the whole.
- `run.restore { runId, snapshotId, parts }` names the parts to put back, each with its size and hash. The runner fetches
  each with `snapshot.fetch`, checks it, and unpacks it where the part's **name** says, by its own records: a workspace
  of that run, or the session folders its descriptor of that backend lists. Nothing in an archive can name a place
  outside those folders: an entry with an absolute path or `..` is refused, links are made last so that nothing is
  ever written through one, and a session folder that the runner's descriptor does not list is refused. Each folder
  is unpacked beside its place and moved there when whole. The run must have no running agent there.
- Every one of these is safe to repeat. `run.snapshot` with the same `snapshotId` answers with the same parts;
  `run.restore` of a snapshot already put back changes nothing and says `alreadyRestored`.
- Neither message starts, stops or speaks to an agent. What was said to an agent before the snapshot is not said again
  afterwards (section 5).

### 8.2 Control requests, runner to control plane

| Method           | Does                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `bundle.fetch`   | A range of a bundle, by digest. The runner checks the digest of the whole before it uses any of it.              |
| `secret.request` | The values of the references one agent's spawn named. Answered with values only for a hosted runner (section 9). |
| `lease.renew`    | Renews the leases of the runs it holds.                                                                          |
| `snapshot.fetch` | A range of a part named in a `run.restore` this runner is serving (feature `run.snapshot`).                      |

### 8.3 Events, runner to control plane

| Event                 | Says                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `agent.status`        | An agent changed state: starting, idle, busy, unhealthy, stopped.                        |
| `runner.capabilities` | What the runner can do changed. Replaces what `hello` said.                              |
| `consent.updated`     | A person on the machine approved or refused a digest.                                    |
| `runner.update`       | Feature `update.policy`: `downloading`, `draining`, `updated`, `rolled_back`, `failed`.  |
| `workspace.changes`   | What one agent turn changed in its workspace (feature `workspace.changes`, section 8.6). |

There are no events from the control plane to a runner in this version.

### 8.4 Responses

`res` carries `id`, the `method` it answers and the typed `result`. `err` carries `id`, `method` and
`error { code, message, retryable }`. Echoing the method makes every response checkable on its own, which the secret
rule relies on. A request whose method the receiver does not know is answered `err` with `method_not_found`; the
connection stays up. A request for a method the receiver knows whose `params` do not fit its schema is answered `err`
with `invalid_params`, with a message that says which part; the connection stays up too. Either request still takes
its number and is acknowledged like any other frame, so a refused request is never a gap. (A frame that is not a
request and does not fit, a frame that is not JSON, or a break of the numbering or the invariants of section 9, closes
the connection: `protocol_error`, `seq_gap`, `invariant_violation`.)

### 8.5 HTTP streams

| Frame        | From          | Carries                                                                  |
| ------------ | ------------- | ------------------------------------------------------------------------ |
| `http.open`  | opener        | Target, binding, method, path, headers, `requestId`, `replay`, `noBody`. |
| `http.data`  | either        | A piece of the request body (from the opener) or the response body.      |
| `http.end`   | either        | "My body is complete." The stream is done when both ends have sent it.   |
| `http.head`  | the other end | Status and headers of the response. Once.                                |
| `http.abort` | either        | The stream is over in both directions; a code, and `dispatched` (5).     |

The control plane opens odd streams, the runner even ones. Ids are not reused within a session.

**Control plane to runner.** The target is `{ kind: 'agent', agentInstanceId }` with the `runId` the request is for.
The runner forwards it to that agent's own loopback listener if, and only if, it started that agent for that run
(`authorizeAgentStream`). Methods are `GET` and `POST`; the path is a path on that listener.

**Runner to control plane.** The target is `{ kind: 'endpoint', endpoint }` with `binding { runId, agentInstanceId }`:
the agent whose stand-in received the request. The control plane serves it if, and only if, it asked this runner to
start that agent for that run and the spawn granted that endpoint (`authorizeEndpointStream`).

| Endpoint    | Methods               | Path                                                                 |
| ----------- | --------------------- | -------------------------------------------------------------------- |
| `mcp`       | `GET` `POST` `DELETE` | `/mcp`                                                               |
| `events`    | `POST`                | `/agent-events`                                                      |
| `artifacts` | `GET`                 | `/api/v1/artifacts/{id}/content`                                     |
| `changes`   | `POST`                | `/workspace-changes/objects/{sha256}` (the runner only, section 8.6) |

A tool result of the control plane may name this endpoint (and the others) as a stand-in reference, for example a
download link `krama-standin://endpoint/artifacts/api/v1/artifacts/<id>/content?ticket=<ticket>`. The control plane does
not know the loopback address of an agent's stand-in; the stand-in does. In every `mcp` response whose type is JSON or
an event stream it replaces each reference to an endpoint its spawn granted with its own origin (`http://127.0.0.1:<port>`),
so the agent gets a link that works on its own machine. A reference to an endpoint that was not granted stays as it is.

The binding is the caller's identity. The control plane derives the scope of an MCP call or an event from it; an agent
on a runner holds no token of the control plane, and `authorization` does not cross the link.

**Runner to control plane, to another agent** (feature `relay.agent`). The target is `{ kind: 'agent',
agentInstanceId }` with the same `binding { runId, agentInstanceId }`: the agent whose stand-in for that peer
received the request. Methods are `GET` and `POST`; the path is a path on the called agent's listener. This is how an
agent calls an agent that runs on another runner (ADR-0035, "Placement is per agent"): the control plane **relays**.

- **Who may call whom** is decided by the control plane from its own records only (`authorizeRelayStream`): the caller
  is an agent it asked _this_ runner to start for the run the binding names; the callee is an agent of the **same run**
  and the **same organisation**, whichever runner of that organisation holds it; the caller's spawn named the callee in
  `peers`; neither was stopped. A caller that does not check is refused `binding_invalid`; a callee of another run or
  organisation reads exactly like one that does not exist (`agent_not_found`); an agent of the run that is not a
  declared peer is `not_allowed`; a stopped callee is `agent_not_running`. Every refusal is `dispatched: false`.
- **The other hop is an ordinary agent stream.** The control plane opens `{ kind: 'agent' }` with the run's id to the
  runner its record names for the callee, exactly as it does for its own calls, so the callee's runner needs nothing
  new and applies `authorizeAgentStream` and the lease as always. Only the caller's runner needs the feature.
- **Flow control holds end to end.** The control plane reads the request (A2A requests are small; over 4 MiB is
  `too_large`, undelivered) and then hands the response on piece by piece: it takes a piece from the callee's stream
  only when it has written the last one to the caller's, so credit on one link follows credit on the other and a slow
  caller slows the called agent's runner.
- **Replay is preserved** (section 5.1). The caller's runner classifies the request as the control plane does for its
  own calls; the control plane classifies it again from the body and keeps the stricter answer.
- **The card.** A `GET` of the called agent's card is answered with the card as that agent serves it. The caller's
  runner replaces the agent's own address in it with the stand-in's, as the control plane does with its own address
  for the cards it reads.
- **The record.** The control plane writes the relayed call to the run's transcript once, where it relays it, with
  the calling and the called agent, their runners and the organisation (ADR-0013).

A session without the feature never carries this frame: the runner does not open it, and a control plane that
receives one aborts it with `not_allowed` and `dispatched: false`.

**Headers** cross only when they are on the request or response list in `http.ts`. Credentials (`authorization`,
`cookie`, `set-cookie`, `proxy-authorization`) and anything that steers a connection (`host`, `connection`,
`upgrade`, `transfer-encoding`, forwarding headers) are on neither. The sender drops what is not listed; the receiver
refuses a frame that carries one.

### 8.6 Workspace changes (feature `workspace.changes`)

After each agent turn the runner uploads what the turn changed in the agent's workspace, so the record of a run is lossless
(ADR-0013; owner decision OD5: everything is uploaded by default). It is two parts, both additive:

1. **Bodies.** One `POST /workspace-changes/objects/{sha256}` stream to the runner-only endpoint `changes`, with `replay: idempotent`.
   The path names the hash of the body; the control plane checks it, stores the body by that hash (the same body twice is stored
   once), and answers `201` (new) or `200` (it had it). The endpoint is not granted by a spawn and has no stand-in: an agent
   cannot reach it. The stream still needs a binding the control plane recorded for this runner, organisation and run.
2. **The event** `workspace.changes`, sent **after** the bodies it names. It lists the changed files (path, `added`, `modified`,
   `deleted` or `renamed`, size and sha256 now and before, whether binary) and, for each, either the `body` that went up or the
   reason it did not (`omitted`: `too_large`, `binary`, `turn_limit`, `spool_full`, `policy`, `unreadable`), and a `patch` (a
   unified diff of the text files, also a body). `turn.turnId` makes a resent event the same turn. A file that went up as a hash
   only is read on demand with `workspace.read`.

The runner decides the limit (`limits.maxFileBytes`, default 1 MiB, lowered by the machine's own policy). The control plane
records what it is told and never asks for more. A runner offers the feature in `hello`; the control plane never needs to
send anything for it. Without the feature neither the stream nor the event is used.

### 8.7 The rescue channel (feature `rescue`)

A WebSocket is sometimes blocked, stripped or broken by a proxy, an inspection device or a captive network, and a
runner that only knows WebSockets then has no way to say it is alive. The rescue channel is a small HTTPS long poll that
works where a WebSocket does not and does one job: get the runner back onto the WebSocket, or tell a person why it
cannot. It is not a transport: **it carries no frame, no stream and no control message** in this version.

- **Where.** `POST` to `RUNNER_RESCUE_PATH` (`/api/v1/runners/rescue`), beside the connect address
  (`rescueUrlFor`), over `https:` and through the same proxy as the connection. It is authenticated exactly like the
  connection request (section 1): the runner's access token and a DPoP proof that names this method and address, or
  the join token of a hosted sandbox. The identity is the credential's, never the body's.
- **When.** A runner that offered `rescue` polls when the WebSocket cannot be established or kept: after three
  failed attempts in a row (this implementation), where a connection that closes before its `welcome`, or less than 30
  seconds after it, counts as failed. It does not poll a control plane whose last `welcome` did not turn the feature
  on, and it stops polling one that answers `404`, `405` or `501` (an older control plane has no such address). It
  keeps trying the WebSocket on its own schedule while it polls, so a block that is lifted is noticed without a
  directive.
- **The poll** (`rescuePoll`): `sessionId` and `lastReceivedSeq` of the session it would resume, if any; `reason`, from
  a closed list (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`); `attempts`, failed
  in a row; and optionally `runnerVersion` as `hello` says it. Nothing else: unknown fields are refused, not dropped.
- **The answer** (`rescueAnswer`): exactly one directive, from a closed list, and the control plane's `holdMs`. The
  control plane holds a poll for up to 50 seconds (`RESCUE_HOLD_MS`) when it has nothing to say.

| Directive                   | The runner                                                                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retry { afterMs }`         | Tries the WebSocket after `afterMs` (0: now; the control plane has work for it), then polls again if that fails.                                                                                                     |
| `retry_at { url, afterMs }` | The same at another address of the same service, used only if its origin is the connect address's own or one the runner's local settings allow, and never from `wss:` to `ws:` (`acceptRetryAt`). Otherwise ignored. |
| `wait { afterMs }`          | Makes no attempt to connect for `afterMs`, then polls again.                                                                                                                                                         |
| `update { version }`        | Starts its own update flow for that version, as for `update.available` (section 8.1): the control plane names a version, never a place.                                                                              |
| `stop { reason }`           | Stops: it is not allowed to connect (`revoked`, `unauthorized`, `runner_kind_not_allowed`, `version_unsupported`) until something changes.                                                                           |
| `none`                      | Nothing to say: polls again, and keeps trying the WebSocket on its own schedule.                                                                                                                                     |

Both ends pass every poll and every answer through `checkRescueMessage`. It refuses a body that carries a frame, a
stream or a request (`no_frame_in_rescue`), a host, a port or an address other than the one `retry_at` names
(`no_arbitrary_target`), or a credential (`no_credential_in_rescue`), and a body over 4 KiB. A control plane that
receives such a poll answers `400` and does not act on it.

The control plane keeps the list of runners that reach it only through this channel, with when they started, the last
reason and the number of failed attempts, so the web app can show a person that a machine is "reaching Krama through
the fallback" and what usually blocks a WebSocket. A runner leaves the list when its WebSocket is up again, or when it
stops polling. A held poll is also how the control plane says "connect now" to a runner on its way back.

Carrying frames over polls, so that the whole link works without a WebSocket, is possible because every frame is
numbered and acknowledged. It would be another feature, with ordering and flow control rules of its own.

### 8.8 Codes

Three closed lists in `common.ts`: why a connection is refused or closed (`CLOSE_CODES`), why a control request failed
(`CONTROL_ERROR_CODES`), why a stream was aborted (`STREAM_ABORT_CODES`). A code keeps its meaning for ever.

`close` is the last frame of a connection. With `reconnect` the runner may connect again and resume after the given
wait (`going_away`, `heartbeat_timeout`, `busy`, `replaced`). Without it, it must not until something changed
(`revoked`, `unauthorized`, `version_unsupported`, `invariant_violation`).

## 9. Security invariants

These hold in version 1 and must hold in every later version. Each is enforced in `invariants.ts` and has fixtures
under `fixtures/invalid` that must keep failing. The rescue channel (section 8.7) is held to the same rules by
`checkRescueMessage` in `rescue.ts`, with fixtures under `fixtures/rescue/invalid`: it carries no frame, names no host or
port (the one address it may name, `retry_at`, is checked by the runner against its own list), and carries no
credential in a body.

1. **No generic execution.** The method catalogue is closed and has no method that takes a program, arguments, a
   shell line or a script. Beyond the schemas, `checkFrame` refuses any frame to a runner in which such a key appears
   anywhere (`findExecLike`), and refuses a spawn overlay that would add a program, its arguments, its environment or
   its working directory to an agent's configuration, or a tool server started as a child process. What runs comes
   from the bundle, which is named by digest and approved on the machine.
2. **No secret value towards a user's machine.** A secret value exists in exactly one place in the protocol: the
   result of `secret.request`. The schema for frames to a `client` or `inprocess` runner does not contain that result
   (`toRunnerFrame(kind)`), and `checkFrame` refuses any frame to them that carries the `secretValue` key anywhere.
   A spawn carries references for every kind. Only a runner asks for secrets; the control plane has no message that
   reads one from a runner.
3. **No credential in a spawn.** Tokens of the control plane are not sent to runners at all; the authenticated link
   and the stream binding take their place.
4. **Every HTTP stream is bound** to a run and an agent instance, in both directions, and is refused when the binding
   does not match what the receiving end knows. A relayed call is bound to the agent that calls and names the agent
   that is called by instance id; the control plane relays it only between agents of one run and one organisation that
   the caller's spawn named as peers.
5. **No arbitrary target.** No frame has a field for a host, a port or a URL. A path cannot name another host. There
   is no generic TCP stream and no endpoint called "proxy".
6. **Paths stay inside.** Workspace paths are relative with no `..`; the runner still resolves links and checks the
   real location against its own allowed folders.
7. **Addresses are local.** Agents listen on loopback only. The address of an agent never appears in the protocol.
8. **The machine has the last word.** Consent by digest and the local policy are applied by the runner and cannot be
   set, read or widened by any message. The control plane only learns the outcome (`consent_required`,
   `policy_denied`, `consent.updated`).

The key lists in rule 1 are a second line, not the first: the first is that a runner builds an agent's configuration
itself and treats the overlay as data for known fields.

Frames are logged through `redactFrameForLog`, which removes secret values and body bytes.

## 10. Versioning and compatibility

Runners on users' machines are sometimes older than the control plane, and a runner may be written in another
language. So the control plane never requires runners to change in lockstep with it, and everything a runner needs to
be built and checked against a version is published (section 10.3).

### 10.1 Rules

- The version is one integer. It changes only for a change an old peer cannot safely ignore: a field or frame removed
  or given a new meaning, a new required field, a changed rule of sections 4 to 7.
- Within a version, **optional fields** may be added at any time. A receiver drops fields it does not know.
- Within a version, anything a peer would have to _understand_ (a new method, event, frame, endpoint, header or code)
  is added behind a **feature**: a name the runner offers in `hello` and the control plane turns on in `welcome`. It is
  used only when turned on, so a peer never receives something it cannot parse. Version 1 defines eight features:
  `spawn.inputs` (section 8.1; a control plane does not send `inputs` to a runner that has not turned it on),
  `bundle.files` (section 8.1; a control plane does not start an agent that has its own files on such a runner),
  `relay.agent` (sections 5.1 and 8.5; a runner opens no stream to an agent, and is sent no `relay` peer, unless it is
  on), `update.policy` (sections 3 and 8.1; no `update` in `welcome`, no `update.available`, no `runner.update`
  without it), `workspace.changes` (section 8.6; a runner does not send the event or the bodies unless the control
  plane turned it on), `run.snapshot` (section 8.1; a control plane does not hibernate a run whose runner has not
  turned it on), `backends.check` (section 8.1; without it a control plane shows what the runner last reported) and
  `rescue` (section 8.7; a runner does not poll a control plane that did not turn it on, and one that
  never had a `welcome` stops at the first `404`).
- **Negotiation.** The runner offers a range (`protocol.min`..`protocol.max`) and the control plane chooses the
  highest version in both ranges. Features are the names both ends know.
- **A breaking change is a new version**, and the control plane keeps the previous one for a window.
- The invariants of section 9 are not subject to negotiation. No feature and no later version may add generic
  execution, a secret value towards a client runner, or an unbound or freely addressed stream. A change that needs
  one is a change to ADR-0035, not to this document.
- Every change adds fixtures: a valid one for what is new, and an invalid one for each way it must not be used. A
  change to a rule of the link adds or changes an exchange of the conformance kit.

### 10.2 The window

The control plane speaks **the current version and the previous one**. The number is one constant,
`RUNNER_PROTOCOL_VERSIONS_SPOKEN` (2) in `src/common.ts`; with the current version, `RUNNER_PROTOCOL_VERSION`, it gives
the range `RUNNER_PROTOCOL_SUPPORTED` that a control plane built from this package speaks (`supportedProtocolRange`).
Nothing else in the code or the tests states the window.

| The runner announces                | The control plane (speaking `min`..`max`)                                    |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| a range that meets `min`..`max`     | `welcome` with the highest version in both                                   |
| only versions below `min` (too old) | `reject` `version_unsupported`, `supported` = its range, "Update the runner" |
| only versions above `max` (too new) | `reject` `version_unsupported`, `supported` = its range, "Update the server" |

A runner that is rejected does not retry until it has changed (it has been updated, or the server has). A release
goes **server first** (speaking old and new), then runners through their own update, then the minimum runner version
is raised; a runner below the minimum may connect only to update. Dropping the older version is a later release that
raises `min`, never the release that introduces the newer one.

### 10.3 Publication and conformance

For every protocol version `N` the package `@kramahq/runner-protocol` publishes:

- **JSON Schema**, in `schema/vN/`: `to-server.schema.json`, `to-runner.schema.json` and `to-hosted-runner.schema.json`
  (every frame each direction may carry; the hosted one is the only one where a secret value can appear) and
  `index.json` (the frames each file accepts). They are generated from the zod schemas that are the source of truth
  today (`pnpm generate`); a check (`pnpm generate:check`, part of the package's lint, and a test) fails when the
  committed files are stale. The schemas say the shape of a frame. They cannot say what compares two fields or needs
  state: numbering, stream ownership, base64, the path and header rules, the invariants of section 9. The `invalid`
  fixtures and the kit cover those.
- **Fixtures**, in `fixtures/`: a valid frame for everything that exists and an invalid frame for each rule; the
  bodies of the rescue channel in `fixtures/rescue/`, with JSON Schema `rescue-poll.schema.json` and
  `rescue-answer.schema.json` beside the frames' (listed under `messages` in `index.json`).
- **The conformance kit**, in `conformance/vN/`: scripted exchanges as JSON (the handshake and its refusals, resume and
  reset, never-resend, credit, invalid frames and their close codes, heartbeat) and `conformance/README.md`, which says
  how an implementation must behave in each.

The kit is played against both ends. `@kramahq/runner-link` has a harness (`@kramahq/runner-link/conformance`) that
plays it against its own runner side and control-plane side, and against any other implementation that is given as a
`SubjectFactory`. It is only frame replay on a virtual clock, so it runs in the default test run. The control plane's
tests run the kit against the current runner and against each recent released runner they still support (the window
above); a runner in another language is checked the same way, by playing the kit over its transport.

## 11. Open questions

1. **Tokens or binding.** Decided (owner, 2026-12-16): the binding. Agents behind a runner hold no token of the
   control plane; the control plane serves a stream only for an agent it asked that runner to start for that run, from
   its own record, and derives the caller's scope from that record.
2. **Calls between agents on different runners.** Built as the feature `relay.agent` (sections 5.1, 8.5). Still
   open: a request body is read whole by the control plane before it is relayed (4 MiB), which suits A2A and would
   not suit large uploads between agents; and the record of `never` requests the control plane keeps does not survive
   its restart (a restart resets every session, and the runners' own records still hold).
3. **Workspace changes per turn.** Decided and built as the feature `workspace.changes` (section 8.6): an event plus an
   `idempotent` stream to a runner-only endpoint.
4. **Binary frames.** Bodies are text or base64 in JSON. A binary frame form would cut a third off large artifact
   transfers; it would be a feature.
5. **A lapsed lease while offline.** This version fences (no new work) and lets the control plane decide on
   reconnect. Stopping the agents at lapse is safer for cost and worse for long runs on a laptop that sleeps.
6. **How long a session lives** after a drop, how large the runner's spool is, and whether the spool must survive a
   restart of the runner. These are policy values, not protocol, but they decide how often a `reset` happens.
7. **MCP calls across a reset.** They fail to the agent. An idempotency key honoured by the control plane's handlers
   would let the runner finish them instead.
8. **Credentials on a long connection.** Whether a runner renews its short-lived credential by reconnecting with
   resume, or with a message on the link.
9. **Cancelling a control request.** A request has a deadline but no cancel. Workspace reads are short; a spawn that
   waits for consent answers `consent_required` instead of waiting.
10. **The overlay.** Decided (owner, 2026-12-16): the deny-list stays first and always applies; an allow-list, `*` by
    default, may be narrowed by the organisation and by the runner's local policy (section 8.1). Typed fields only would
    still be stronger and would need every wrapper setting Krama sets per run to be named in the contract.
11. **The in-process runner and secrets.** It is treated like a client runner (it resolves references itself). If the
    local server should keep resolving and hand values to it, the rule in section 9 changes from "hosted only".
