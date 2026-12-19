# @kramahq/agent-runtime

This package was split out of `@kramahq/agents`, whose history follows. The A2A gateway of that package is now `@kramahq/gateway`.

## 0.4.0

### Minor Changes

- c4f0b0e: Agents can ask a person. A permission prompt or question raised by a wrapper (`interactions.mode: ask`) becomes a Decision in the inbox when Krama calls the agent itself; the answer is sent back as a structured reply and the step continues. A request that nobody answers is declined shortly before the wrapper's own time limit. In native delegation the calling agent receives the request and may answer it or pass it to a person.

  Wrapper baselines move to a2a-claude 1.2, a2a-codex 2.2, a2a-copilot 3.1, a2a-opencode 2.2 and a2a-antigravity 1.2. Usage is read from the wrapper usage extension; money cost is recorded only when the backend reports it, and a2a-copilot's premium requests are recorded as credits. A failed task carries the wrapper's failure code and whether a retry may help.

- cdc22b8: Agents write only inside their run workspace by default, on every backend, whatever their pack's config asks for: Claude
  runs in `acceptEdits` without pre-approved shell or edit tools, Codex in its `workspace-write` sandbox with a temp directory
  inside the run, and Copilot with its command sandbox switched on. OpenCode no longer has its permission requests approved
  by the wrapper, and Antigravity keeps the SDK's default tool policy. The operator of a machine can switch this off with
  `KRAMA_AGENT_CONFINEMENT=off`; a pack cannot. Codex agents also start in a run workspace that is not a Git repository.
- c4f0b0e: Recover after a crash. On start the server stops agent processes left by the previous server, marks the runs that were in flight as interrupted and, by default, resumes them with a brief of what happened; sleeping runs and runs waiting for a decision carry on. A run that is recovered three times without progress is held for a person.

  On Windows a wrapper is now started as node on its own script instead of through its `.cmd` shim, so the recorded process is the wrapper itself. A leftover wrapper whose recorded process is gone is found by its port together with its config path, never by the port alone. Set `KRAMA_AGENT_SHIM_LAUNCH=1` to start wrappers through the shim as before.

- 7c4940c: Backend descriptors declare how a backend authenticates (`auth`: `apiKey`, `cloudCredential`, `subscriptionLogin`, the variables each needs, and which one a local login provides by default). Built-in descriptors for claude, codex, copilot, opencode and antigravity carry them; modes not yet confirmed against the wrapper are marked so. An agent definition and a pack agent may state `authMode`; when absent, the backend's own local login is meant.
- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- ed88cf6: Add `@kramahq/runner-core` (ADR-0035), the core every runner shares. It starts agents for runs through the agent runtime and gives each agent that may call the control plane a loopback stand-in for the MCP endpoint, the event sink and artifacts. A stand-in serves only the endpoints the spawn granted, takes loopback host names only, and passes on only the headers that cross the runner link, never credentials; the runner, not the agent, says who is calling. Requests go to an `Upstream`: the runner link later, or the server in the same process through `InProcessUpstream`. Events wait in a bounded spool while the control plane is unreachable and are sent in order when it is back; MCP and artifact calls wait for it up to a limit. Every outgoing frame passes through one `publish` function, which sends frames as they are for now. `krama-standin://` references in a spawn are checked against what it grants and replaced with loopback addresses, and a local policy limits backends and workspace folders. The agent runtime now reports the folder its workspaces live in (`workspaceRoot`).
- 84aec31: The runner updates itself, driven by the server and verified by the runner. A small launcher (the installed `krama`) starts the current version from `runner/versions/<v>/`, switches to a newer one the runner unpacked, and goes back to the previous version when the new one does not connect and pass its health check within two minutes. The runner builds the release address itself from a fixed host, checks the minisign signature of the release manifest against a key built into the program and the SHA-256 of the file, never goes to an older version, stops taking new runs, lets active runs finish within ten minutes and restarts. `scripts/release-sign.mjs` signs and publishes a release in the pipeline (the key comes from the environment). The install scripts check the signature of `SHA256SUMS`. Wrappers pinned by a backend descriptor are installed by the runner into its own folder on first use with the user's npm, and the provider CLI versions are reported.
- 091d128: Split `@kramahq/agents` in two (ADR-0037). `@kramahq/gateway` holds the A2A gateway the server uses to talk to agents: codec, egress policy, card trust, auth and interactions. `@kramahq/agent-runtime` holds what starts and supervises wrapper agents on one machine: the process manager, port allocator, process ledger and orphan reaping, process-tree stop, workspaces, direct launch on Windows, the config builder, backend descriptors and their registry, `krama doctor` checks and the backend scaffold. The agent runtime imports nothing of the control plane, so every runner can use it; it has its own types for agents, spawn requests and backend descriptors, and the server adapts it to the engine's `AgentRuntime` port. Behaviour does not change. `@kramahq/agents` is no longer published; import from the two new packages instead.

### Patch Changes

- bad7964: Set `KRAMA_DEBUG_LISTENERS=1` to write how long each lookup of the process listening on a port takes, and what it returned. This finds out why the lookup is slow on some Windows machines.

## 0.3.1

### Patch Changes

- 7e54834: Report the A2A versions the gateway really speaks (1.0, with the 0.3 compatibility fallback) in the capabilities response. Both read one exported list, and a test checks they agree.
- bc1d7e5: Pass the secrets a pack binds by name to the agent it starts, even when the backend does not declare that variable (for example a token in the pack's own MCP server headers). A binding that cannot be resolved is now reported. Ambient variables that are not bound still do not reach the agent.
- 80a8b0d: Pin built-in wrapper installation hints and doctor checks to the supported versions. Allow Codex's existing CLI login as an alternative to an API key, and support selecting the Codex CLI path in the gated real-wrapper smoke test.
- Updated dependencies [720b872]
- Updated dependencies [25ea47f]
- Updated dependencies [c66ef1d]
- Updated dependencies [1a4d17f]
- Updated dependencies [5591c50]
- Updated dependencies [3784a7b]
- Updated dependencies [4bf5632]
- Updated dependencies [3ffd71b]
  - @kramahq/contract@0.3.0
  - @kramahq/engine@0.4.0

## 0.3.0

### Minor Changes

- 55fa219: A delegation is now a durable send. The step records its A2A `messageId` and a delivery state (`pending`, `sent`, `uncertain`) before anything is sent, and the gateway uses that id on the wire. A failure before the request left (the gateway marks it `dispatched: false`) is retried with backoff under the same id; a failure after it may have left, or a restart that finds a send never confirmed, is reported as `uncertain` and is never sent again, and a repeat of the same idempotency key reports it instead of repeating it. A stream that drops after the agent answered is followed again with `SubscribeToTask` and settled with `GetTask`, artifacts the agent repeats are stored once, and a state that arrives after the task has finished is ignored. After a restart `failOrphaned` asks the agent what it holds: a finished task is taken over, a running one is canceled, and nothing is resent.

### Patch Changes

- Updated dependencies [55fa219]
  - @kramahq/engine@0.3.0
  - @kramahq/contract@0.2.0

## 0.2.0

### Minor Changes

- bfcfd89: The agent gateway now speaks A2A v1.0 through the official `@a2a-js/sdk` client. It reads each agent's card (`supportedInterfaces`), sends `A2A-Version: 1.0`, and uses the JSON-RPC or HTTP+JSON interface the card advertises; agents that only speak 0.3 are reached through the SDK's compatibility layer. Calls to external agents are hardened: public addresses only, no redirects, a response size cap, an origin allow-list, and credentials sent only to the origin they were issued for. `AgentRef` gains an optional `external` flag, `A2AGateway.inspect()` returns an advisory card report, and the `jsonRpcPath` and `fetch` options are gone (the card says where to call).

### Patch Changes

- Updated dependencies [bfcfd89]
- Updated dependencies [5b37459]
  - @kramahq/engine@0.2.0

## 0.1.0

### Minor Changes

- 3d8d119: Add the A2A gateway: streams `message/stream` into normalised state, sideband, artifact and usage events, resumes conversations by contextId, surfaces input-required, enforces total and inactivity timeouts and cancels the remote task. Adds the `credits` usage unit for provider billing weight.
- 28c8667: Add the access decision flow: a wrapper's permission request for a path outside the workspace raises an `access` Decision (allow once, allow for project, deny), the same delegation continues with the answer, and project grants are remembered. The gateway reads a provisional `x-access-request` marker (wrapper task W3).
- c8f636f: One flow for what agents report. Activity and usage from the A2A stream and from the new always-on event sink (`POST /agent-events`, loopback, bearer token, size cap) go through the same ingest and the same normaliser, so an agent's activity looks identical whichever way it was reported. Agents that Krama does not call itself (native-mode workers) get the sink in their derived config, which is the only way to see their own tool calls and usage; agents Krama calls directly stay on the A2A stream, so nothing is counted twice. Events are attributed by their own correlation context, then by the token's claims; an event that cannot be attributed, or contradicts its token, is counted and parked, never guessed. A retried event counts once. Krama's gateway now sends the correlation context (`trace_id`, `parent_agent_id`, `propagated_metadata.run_id`) with every request, and `cost.updated` events name the agent that reported.
- 41efae5: Run an agent graph. A pack may now declare an `orchestrator` and an `agents` catalogue wired by `subAgents` (with hints). In `native` delegation the runner starts every reachable agent leaf first, waits for each to answer, and configures each parent with exactly its children's live addresses; an agent shared by two parents is one instance per run, external agents are referenced but never started, and everything is stopped with the run. An agent's own wrapper config is kept as it is: Krama derives a per-run copy (port, workspace, `subAgents`, prompt hints) with owner-only permissions and removes it on stop. A roster-only pack runs as a one-level graph, so existing packs behave as before. The prompt lists each agent with its description and when to use it.
- a473487: Agents keep their address. A restarted agent (after a crash, a failed health check, or an explicit restart) comes back on the same port, so agents that were given its address keep working. At every orchestrator turn the runner checks the graph: an agent that died is brought back in place, and if its address could not be kept, everything that was given the old address is stopped and started again with the new one, leaf first. A replaced orchestrator is told the run was interrupted and resumed.
- 4a894c6: Add the backend registry: a declarative descriptor per A2A wrapper (claude, codex, copilot, opencode, antigravity), option validation, launch/config builder that maps common settings to each provider's keys, prerequisite checks, a scaffold command, and `AgentDefinition.backend.options/common/secrets`.
- 4d0036f: Add agent definition loading and validation (role/variant folders with agent.yaml, prompt.md and context.md, checked against the backend registry), capability matching ranked by coverage, backend and cost hint, and roster resolution with `roster_unsatisfied`.
- 171a192: Add the agent process runtime: dynamic ports, cross-platform process-tree termination, workspaces, health checks with restart policy, idle reaper, orphan cleanup after a crash, and the `AgentRuntime` port.

### Patch Changes

- d3bbcb3: Add the orchestrator MCP server (Streamable HTTP, scoped tokens) exposing get_run, query_agents, delegate_to_agent, record_phase_outcome, request_decision, store_artifact, get_artifact and get_budget, with every call checked by engine invariants and failures returned as typed errors. Adds `SpawnSpec.env` and an in-memory `FakeAgentRuntime`.
- Updated dependencies [3d8d119]
- Updated dependencies [28c8667]
- Updated dependencies [c8f636f]
- Updated dependencies [41efae5]
- Updated dependencies [d3b87dd]
- Updated dependencies [a473487]
- Updated dependencies [4a894c6]
- Updated dependencies [eadcf8e]
- Updated dependencies [4d0036f]
- Updated dependencies [31058b0]
- Updated dependencies [4b47415]
- Updated dependencies [1d5902a]
- Updated dependencies [f87c1bb]
- Updated dependencies [d3bbcb3]
- Updated dependencies [08c9997]
- Updated dependencies [171a192]
- Updated dependencies [8301655]
- Updated dependencies [0c9b7b2]
- Updated dependencies [195e3b8]
  - @kramahq/contract@0.1.0
  - @kramahq/engine@0.1.0
