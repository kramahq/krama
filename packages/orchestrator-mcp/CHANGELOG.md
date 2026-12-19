# @kramahq/orchestrator-mcp

## 0.3.0

### Minor Changes

- c4f0b0e: Recover after a crash. On start the server stops agent processes left by the previous server, marks the runs that were in flight as interrupted and, by default, resumes them with a brief of what happened; sleeping runs and runs waiting for a decision carry on. A run that is recovered three times without progress is held for a person.

  On Windows a wrapper is now started as node on its own script instead of through its `.cmd` shim, so the recorded process is the wrapper itself. A leftover wrapper whose recorded process is gone is found by its port together with its config path, never by the port alone. Set `KRAMA_AGENT_SHIM_LAUNCH=1` to start wrappers through the shim as before.

- 117e152: A decision can be snoozed and handed on, and a run can be resumed with a note (#23). `POST /decisions/{id}/defer` keeps a pending decision out of the default inbox view until a time (in the future, before its deadline, at most 30 days ahead); it stays answerable and the run keeps waiting. `POST /decisions/{id}/reassign` replaces who may answer it and notifies them (`decision.reassigned`); an approver may hand on only a decision that is theirs, an operator any. `GET /decisions?deferred=false|true` filters snoozed ones. `POST /runs/{id}/resume` now passes its `context` to the orchestrator as a note and records it in the run transcript. All three are on the control audit chain. The inbox has a Snooze menu and a "Snoozed" list, "Hand to someone else" is under "More options", and a run can be resumed with a note.
- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- c4f0b0e: Every agent Krama starts now receives one Krama guide after its own persona: how the shared workspace works, how to hand work back, when to ask a person, and, for orchestrators, how runs, sleeping, schedules and the Krama tools work. The guide is built from sections chosen by the agent's role and abilities, and its tool list comes from the tool definitions. Krama's own MCP servers and the sub-agent bridge are pre-approved for the agent, so a Claude orchestrator can call them without a prompt. The caller's identity is taken from the signed token when it is present.
- 46614be: Agents start where their run's placement decided. A pack may state `placement` in `krama-pack.yaml` (`default`, `orchestrator`, per agent id); creating a run decides each agent's place, records it on the run with the reason, and refuses a run that cannot be placed with a plain explanation. The runtime's `place` follows the recorded decision (the run's own sandbox for hosted agents; a run whose runner is away is placed again only while nothing of it has started). `--hosted-packs` and the development `preferClientRunner` are deprecated aliases for a server-wide `hosted` default and the `preferClient` policy. New `--hosted-auto` (`KRAMA_HOSTED_AUTO`) lets automatic placement host agents that have an organisation credential.
- 270dfdd: A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.
- 14246f0: Agents on another machine work fully. Download links in tool results name the agent's own stand-in (`krama-standin://endpoint/artifacts/...`), and the stand-in resolves them to its loopback address, so a link works wherever the agent runs. Attached files are no longer copied on the server's disk: a spawn lists them (`inputs`, behind the feature `spawn.inputs`) and the runner fetches each by reference through its link into the run's shared workspace, checking size and sha256, under the same `inputs/<name>` paths and manifest. A workspace has one id everywhere: `shared`, or the agent's directory name, which is now also what `RunnerAgent.workspaceId` carries (it was a relative path).
- 78d4dc7: Runs work in every organisation, not only the built-in one. The orchestrator runner, the MCP endpoint and the event collector act through the engine and ports of the organisation of the run they serve (their per-run tokens now name it), the gateway's transcript tap writes to that organisation's transcript, start-up recovery covers every organisation the server holds, and a webhook fires in its schedule's organisation. Agents carry their organisation: `RemoteAgentRuntime` records it on each agent and in the hub's binding, and the agent routes answer only for the caller's organisation. A local install is unchanged. New: the `inProcessOrgs` option gives other organisations a runner on this machine.
- 5788999: Several control-plane replicas on one Postgres database. A run is driven by one replica at a time (a lease row with an expiry and a fencing token); a replica that dies or shuts down hands its runs to the others, which recover them as after a crash. Runners may connect to any replica: the others see them, send them control requests and A2A streams, hear their events, and serve an agent's call for a run they drive; revoking a runner ends its link everywhere. Event streams on any replica see events appended by any other. Replicas talk through a small `ReplicaBus` port, on Postgres `LISTEN/NOTIFY` first (the embedded database's own notifications in tests). Start with `--replicas` (`KRAMA_REPLICAS=1`) and a database URL; a local install is unchanged. The server answers `/healthz` and `/readyz`, and the Helm chart takes `replicaCount` above 1 with probes, a rolling update and a PodDisruptionBudget.
- c4f0b0e: Add triggers. A schedule starts a run of a pack from a cron expression, an interval, a single time or a signed webhook. Schedules can be paused, resumed, fired now and previewed, keep a history of their fires, skip or allow overlapping runs, and either catch up with one run or drop the fires missed while the server was down. A run can sleep until a time and is woken by a timer (new run status `waiting`, events `run.waiting` and `run.woken`). Decisions expire through the same timer queue. Orchestrators get the tools `sleep_until`, `schedule_create`, `schedule_list` and `schedule_cancel`; a schedule made by an agent stays `proposed` until a person confirms it.

  Webhooks are protected against replay: the signature covers a timestamp (`x-krama-timestamp`, accepted within five minutes) and each delivery id is remembered for 24 hours. **Breaking:** `x-krama-signature` is now `sha256=HMAC(secret, timestamp + "." + body)`; a signature over the body alone is refused. GitHub-style `x-hub-signature-256` is accepted with `x-github-delivery`.

### Patch Changes

- 596c5b5: Enforce a run's budget cap. A cost report that reaches the cap opens one budget decision whatever the run is doing
  (including while another decision is pending), and answering a decision, Resume, a wake-up and recovery after a restart
  no longer set the run going until a person raises the cap, waives it or stops the run. An orchestrator turn that is
  running when the cap is reached is ended. "Raise the cap" refuses a figure that is not above what was already spent.
- 7c4940c: Backend descriptors declare how a backend authenticates (`auth`: `apiKey`, `cloudCredential`, `subscriptionLogin`, the variables each needs, and which one a local login provides by default). Built-in descriptors for claude, codex, copilot, opencode and antigravity carry them; modes not yet confirmed against the wrapper are marked so. An agent definition and a pack agent may state `authMode`; when absent, the backend's own local login is meant.
- b7d6592: Install reusable wrapper-config agents from Git through a reviewed preview and consent. Add the agent-definition lifecycle API and SDK operations, shared standalone config validation, and original-config launch support for installed definitions. Updates and rollback preserve pinned versions and refuse changes while active runs may use an agent.
- 43347c8: Add `@kramahq/runner-hub` (ADR-0035): the control plane's end of the runner link. `RunnerHub` keeps the registry of connected runners (organisation, kind, capabilities), serves bundles, and answers agents' MCP calls and events only for an agent it asked that runner to start for that run, adding the run's credential on the server side so no token crosses the link. `RemoteAgentRuntime` is the engine's `AgentRuntime` on runners: it maps a `SpawnSpec` to the protocol's spawn (a bundle by digest, stand-in references for the endpoints and peers, secrets by reference, the overlay checked against the deny-list and the organisation's allow-list) and starts, stops, restarts and lists agents by control requests. Agents have a hub address (`http://<agent instance>.agents.krama.invalid`) that the gateway reaches through the hub's transport; A2A sends, cancels and replies are opened once (named by their message id), reads may be opened again.

  The server starts every agent through a runner: an in-process runner connected to the hub over the in-memory link, so a local install exercises the same protocol code as the hosted service. The direct path to the process runtime is gone. Secrets that a caller's external sub-agents need are now bound by reference in its definition instead of passed as values. An orchestrator stopped while its agent was still starting no longer waits for its first turn forever.

- 2a40006: Add the tool catalogue: one place where an organisation describes the tools (MCP servers) its agents may be given.
  A tool is described once and Krama writes the entry each backend reads. Nothing is allowed by being listed: an
  administrator allows a tool, which pins its description, hosts and secrets, and a newer description is not used until it
  is allowed again. New routes under `/tools`, the Studio change `useTool`, and the table `tool_catalogue`.
- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [d26503f]
- Updated dependencies [b44bc05]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0

## 0.2.0

### Minor Changes

- c66ef1d: Work out what a graph pack will really run before accepting its run: the run now records the backend and model its orchestrator will start with, and the backend policy is checked for every agent Krama starts for it. A caller's orchestrator backend, model or definition override on a graph pack is refused with a clear error instead of being recorded and ignored.
- 1a4d17f: Run a pack with no methodology. `methodology` and `roster` are now optional (deprecated). A run of such a pack has one implicit phase until the orchestrator declares phases with the new `set_plan` tool (it may revise phases that have not started). Loop-backs are capped by platform policy, and in review mode the engine raises one final approval before the run can complete. A graph pack now also runs with relay (`krama`) delegation: the orchestrator delegates to its direct agents by name.

### Patch Changes

- b4498c9: Generate Krama's own MCP entry in the shape each backend reads: `remote` for OpenCode, and a pre-approved tool mode for Codex so headless runs can call the governance tools. Both are routine calls back to the platform, not a person's approval.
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

## 0.1.2

### Patch Changes

- Updated dependencies [55fa219]
  - @kramahq/engine@0.3.0
  - @kramahq/contract@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies [bfcfd89]
- Updated dependencies [5b37459]
  - @kramahq/engine@0.2.0

## 0.1.0

### Minor Changes

- c8f636f: One flow for what agents report. Activity and usage from the A2A stream and from the new always-on event sink (`POST /agent-events`, loopback, bearer token, size cap) go through the same ingest and the same normaliser, so an agent's activity looks identical whichever way it was reported. Agents that Krama does not call itself (native-mode workers) get the sink in their derived config, which is the only way to see their own tool calls and usage; agents Krama calls directly stay on the A2A stream, so nothing is counted twice. Events are attributed by their own correlation context, then by the token's claims; an event that cannot be attributed, or contradicts its token, is counted and parked, never guessed. A retried event counts once. Krama's gateway now sends the correlation context (`trace_id`, `parent_agent_id`, `propagated_metadata.run_id`) with every request, and `cost.updated` events name the agent that reported.
- 41efae5: Run an agent graph. A pack may now declare an `orchestrator` and an `agents` catalogue wired by `subAgents` (with hints). In `native` delegation the runner starts every reachable agent leaf first, waits for each to answer, and configures each parent with exactly its children's live addresses; an agent shared by two parents is one instance per run, external agents are referenced but never started, and everything is stopped with the run. An agent's own wrapper config is kept as it is: Krama derives a per-run copy (port, workspace, `subAgents`, prompt hints) with owner-only permissions and removes it on stop. A roster-only pack runs as a one-level graph, so existing packs behave as before. The prompt lists each agent with its description and when to use it.
- a473487: Agents keep their address. A restarted agent (after a crash, a failed health check, or an explicit restart) comes back on the same port, so agents that were given its address keep working. At every orchestrator turn the runner checks the graph: an agent that died is brought back in place, and if its address could not be kept, everything that was given the old address is stopped and started again with the new one, leaf first. A replaced orchestrator is told the run was interrupted and resumed.
- 31058b0: Add delegation modes. A run's orchestrator reaches its workers either through its own A2A sub-agent tools (`native`, the default) or through Krama's `delegate_to_agent` relay (`krama`). The mode is set by platform policy (`defaultDelegation`) or per run (`orchestrator.delegation`). In `native` mode the runner starts every rostered worker, generates the orchestrator's `subAgents` config from exactly that roster, withholds the relay tools, and uses a mode-specific prompt. Runs created before this change keep relaying.
- d3bbcb3: Add the orchestrator MCP server (Streamable HTTP, scoped tokens) exposing get_run, query_agents, delegate_to_agent, record_phase_outcome, request_decision, store_artifact, get_artifact and get_budget, with every call checked by engine invariants and failures returned as typed errors. Adds `SpawnSpec.env` and an in-memory `FakeAgentRuntime`.
- 08c9997: Add the orchestrator runner: a neutral prompt template plus the pack's methodology, an orchestrator agent started per run with a scoped MCP token, questions turned into Decisions, answers relayed back, pause/resume/stop handling, nudging, and restart recovery without duplicating completed delegations (step idempotency keys). Adds `Methodology.guidance`, `Step.key`, `RunService.block/fail` and `StepService.failOrphaned`.

### Patch Changes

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
