# @kramahq/runner-hub

## 0.1.0

### Minor Changes

- c260312: An agent's by-reference artifact reads go through its stand-in and the hub. A spawn grants the `artifacts` endpoint when the control plane has an address for it; the hub checks the call against its record of the agent, the run and the grant as it does for MCP and events, and the runner sends it as a read that may be repeated.
- 656092b: Autoscaling of the sandbox pool. A pool controller sizes each organisation's warm pool from its recent sandbox starts, the runs waiting and its concurrent-runs quota (held to a cap per organisation and one for the platform), grows at once and shrinks to nothing only after demand stayed low. It runs on one replica at a time (a named leader lease on the database) and each round is idempotent. Sandbox pods carry the organisation's class resources, a priority class (the pods of a warm pool give way first), tolerations and a node selector for a dedicated sandbox node pool, and annotations the cluster autoscaler and Karpenter read, so nodes scale without Krama owning them; a run takes a sandbox of its own when a pool has nothing warm yet. Metrics at `GET /metrics` (`KRAMA_METRICS=1`, a bearer token beyond loopback): queue length, warm, active and pending sandboxes per organisation, and the time to a sandbox.

  The dense tier, optional and off by default: an organisation's administrator can choose to have its runs share one long-lived sandbox of its own (or a small fixed set) where the platform offers it, as separate processes and workspaces. It never holds another organisation's run, stays inside the organisation's namespace and network policy, has a limit of runs a pod, and falls back to a sandbox per run when full. A run in a dense sandbox is given back by stopping its agents and cleaning its workspace, not by deleting the pod. Hosted runs now ask for their sandbox in their own organisation.

  New operations `getOrgSandboxes` and `setOrgSandboxes`.

- 8e93198: Agents on different runners can call each other directly (native delegation across placements). An orchestrator in a hosted sandbox can call coding agents on a person's machine: the caller's runner gives it a loopback address for the other agent, and the control plane relays the call to the runner that holds it.

  - **Protocol:** a new feature, `relay.agent`. A runner may open a stream to an agent of the same run (`target: { kind: 'agent' }`, bound to the calling agent), and a spawn may mark a peer `relay`. The control plane relays only between agents of one run and one organisation that the caller's spawn named as peers. Only the calling agent's runner needs the feature; an older runner can still be called.
  - **Never sent twice:** a relayed send keeps the rule of ADR-0030 across both links. After a reset on either side the calling agent is told the outcome is uncertain and reads the task instead of sending again.
  - **Transcript:** a relayed call is recorded once in the run's transcript, with the calling and the called agent, their runners and the organisation.
  - **Placement:** agents that call each other still share a runner when one can take them all. When none can, they are placed apart and the placement reasons say which calls are relayed; if the caller's runner is too old to ask for the relay, the run is refused as before and the message names the runner to update.
  - **When a runner is away:** a call to an agent whose runner is not connected is refused undelivered, with how long the run still waits for that runner.

- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- 0b45558: Hosted sandboxes connect over the WebSocket. `GET /api/v1/runners/connect` exists whenever a provisioner is configured and takes the one-time join token as the bearer credential: the hub checks it before the upgrade (`peekJoin`) and admits the runner as `hosted` for its one run; an admin token is accepted only with `--dev-runner-connect`. The runner container dials with `@kramahq/runner-ws`, and the Docker adapter allows a plain `ws://` address on the container network. The token works once, so a runner whose link is lost exits (M13.3b replaces this with runner identity).
- c9e42a0: The hub offers the `workspace.changes` feature, serves the runner-only `changes` endpoint with `serveChangeBodies` (a body is stored under its own hash or refused), and reports a runner's `workspace.changes` event as a hub event after checking it against its own record of the agent, run, runner and organisation.
- 4622f7a: M13 follow-ups (#124). Workspace browsing reaches every runner that holds part of a run: a run whose agents are on several runners lists the workspaces of each (those of another runner than the one it was placed on as `<runnerId>.<id>`), and a runner that is away leaves only its own out; the hub gains `placementsOf(runId)`. A hibernated run's snapshot now counts against the organisation's storage while it is kept, in the same transaction as the run's record; a snapshot is asked for no larger than what is left of the limit, and a run is not hibernated when the storage is full. The usage report says storage covers artifacts and snapshots.
- 485e3c1: Quotas per organisation (ADR-0036). Each organisation has limits for active runs, runs per day, hosted sandbox minutes per month, stored bytes and connected runners; a local install and the built-in organisation are unlimited unless a limit is set, and a hosted deployment sets defaults with `quotas` in `policy.json` or `KRAMA_QUOTA_*`. A run over the concurrent limit is created in the new `queued` state and starts, oldest first, when a run ends or the limit is raised; a run over a hard limit is refused with the `quota_exceeded` problem code and a plain sentence. Usage is kept in counters (new `org_quotas` and `org_counters` tables under row-level security), so reading it scans nothing. `GET /orgs/{orgId}/usage` shows an organisation's administrators their numbers against their limits, `PUT /orgs/{orgId}/quotas` lets platform administrators (the local token, or people named in `platformAdmins` or `KRAMA_PLATFORM_ADMINS`) change them, uploads are refused over the storage limit, and the runner hub turns away a runner over its organisation's limit. The web app shows a queued run in plain words and has a Usage & limits page for administrators.
- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- d26503f: A schedule's target (its machine, or the hosted sandbox it fell back to) becomes the placement request of the run it starts and is recorded in the run's placement. An agent whose runner was named (by a schedule or by the run) starts there or not at all; one placed automatically is placed again only while nothing of the run has started. A refusal caused only by an offline runner reports `runnerOffline`, and a run started by a schedule, webhook or event is then created unplaced instead of refused.
- 46614be: Agents start where their run's placement decided. A pack may state `placement` in `krama-pack.yaml` (`default`, `orchestrator`, per agent id); creating a run decides each agent's place, records it on the run with the reason, and refuses a run that cannot be placed with a plain explanation. The runtime's `place` follows the recorded decision (the run's own sandbox for hosted agents; a run whose runner is away is placed again only while nothing of it has started). `--hosted-packs` and the development `preferClientRunner` are deprecated aliases for a server-wide `hosted` default and the `preferClient` policy. New `--hosted-auto` (`KRAMA_HOSTED_AUTO`) lets automatic placement host agents that have an organisation credential.
- 9769346: Runner API gaps the Machines pages found (#110). A machine can be renamed by its owner or an administrator (`PATCH /runners/{id}`, audited as `runner.renamed`; a revoked one keeps its name). An enrolment token nobody used can be revoked by an administrator (`POST /runner-enrolments/{id}/revoke`, state `revoked`, audited); a used one is refused with `409`, and a revoked token is never spent. `RunnerSummary.lastSeenAt` says when the service last heard from a machine: the record keeps it when its link goes quiet, so "Offline since" survives a server restart. For administrators a runner also shows `link` (state, session, when its runs stop waiting) and `runs` (the runs it holds agents of on this replica, with its lease on each). The web app has Rename on a machine, Revoke on an unused token, and these details under "Details". The mock serves both operations, and `POST /__mock/runners` takes any runner field to show a state.
- c9728c7: Krama is now the OAuth authorization server for its runners (ADR-0038), built on `oidc-provider`: RFC 8414 metadata and a JWKS with rotating signing keys (encrypted at rest under the identity key), authorization code with PKCE (S256 only) and loopback redirects (RFC 8252), the device grant (RFC 8628), `client_credentials` with `private_key_jwt`, revocation, and registration of a runner's own key (RFC 7591) only with an approved attach or a one-time enrolment token. Access tokens are 15-minute JWTs (RFC 9068) for the runner connect endpoint, bound to the runner's key with DPoP (RFC 9449; proofs checked for method, address, age, replay and token hash). `RunnerAuth.verifyRunnerAccess(request)` is what the connect endpoint calls. An approval page asks the signed-in person "Attach this computer to this organisation?" (role `operator` or higher by default, set per organisation). Runners are principals of an organisation, owned by the person who attached them, stored under row-level security (migration 0007); the API lists them (`/runners`: administrators see all, anyone else their own), revokes them (the live link is closed through `RunnerHub.revoke`) and manages the organisation's runner settings and single-use, hour-long enrolment tokens (off by default). Attach, enrolment, token failures, key rotation and revocation are on the organisation's audit chain.
- 14246f0: Agents on another machine work fully. Download links in tool results name the agent's own stand-in (`krama-standin://endpoint/artifacts/...`), and the stand-in resolves them to its loopback address, so a link works wherever the agent runs. Attached files are no longer copied on the server's disk: a spawn lists them (`inputs`, behind the feature `spawn.inputs`) and the runner fetches each by reference through its link into the run's shared workspace, checking size and sha256, under the same `inputs/<name>` paths and manifest. A workspace has one id everywhere: `shared`, or the agent's directory name, which is now also what `RunnerAgent.workspaceId` carries (it was a relative path).
- 275884c: A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

  The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.

- a215e49: Follow-ups to the rescue channel (#146). The web app shows a machine whose WebSocket is blocked as "Reaching Krama through the fallback", with the server's hint for anyone and the reason, attempts and times for administrators, instead of plain "offline". `krama runner status` says when the runner reaches Krama through the fallback and why (`--verbose` adds the detail). The container runner (hosted sandboxes) and the development runner offer the `rescue` feature too, polling with the same credential as their connection. With several server replicas, each tells the others which runners poll its rescue desk, so any replica lists them, and a replica that wants a runner whose poll another replica holds asks that replica to nudge it.
- 43347c8: Add `@kramahq/runner-hub` (ADR-0035): the control plane's end of the runner link. `RunnerHub` keeps the registry of connected runners (organisation, kind, capabilities), serves bundles, and answers agents' MCP calls and events only for an agent it asked that runner to start for that run, adding the run's credential on the server side so no token crosses the link. `RemoteAgentRuntime` is the engine's `AgentRuntime` on runners: it maps a `SpawnSpec` to the protocol's spawn (a bundle by digest, stand-in references for the endpoints and peers, secrets by reference, the overlay checked against the deny-list and the organisation's allow-list) and starts, stops, restarts and lists agents by control requests. Agents have a hub address (`http://<agent instance>.agents.krama.invalid`) that the gateway reaches through the hub's transport; A2A sends, cancels and replies are opened once (named by their message id), reads may be opened again.

  The server starts every agent through a runner: an in-process runner connected to the hub over the in-memory link, so a local install exercises the same protocol code as the hosted service. The direct path to the process runtime is gone. Secrets that a caller's external sub-agents need are now bound by reference in its definition instead of passed as values. An orchestrator stopped while its agent was still starting no longer waits for its first turn forever.

- c260312: Runs have leases on the runner. `LinkedRunner` keeps the lease each spawn grants and renews it with `lease.renew` every third of its time (and at once after a reconnect). A lease that could not be renewed in time has lapsed: the run is fenced and new A2A streams for it are refused with `lease_lapsed` until the control plane answers `held`; `released` stops the run's agents. The hub forgets stopped agents after a grace period (`RemoteAgentRuntime.sweep`), keeping where a run was so its workspaces can still be read.
- ae06553: The `RunnerProvisioner` port creates runners on demand for a run: `acquire` returns a lease once the runner has connected, `release` removes it, and `recover` removes what a crashed server left behind. The in-process runner is the `inprocess` adapter (`InProcessProvisioner`). The hub gains `JoinTokens` (a temporary, signed, one-use credential scoped to one organisation, run and runner, replaced by the runner identity of M13.3b), `acceptJoin`, and `whenConnected`. A runner admitted for a run is never given another run's agents, and `RemoteAgentRuntime` has a `beforePlace` hook where a server starts a run's sandbox.
- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- 78d4dc7: Runs work in every organisation, not only the built-in one. The orchestrator runner, the MCP endpoint and the event collector act through the engine and ports of the organisation of the run they serve (their per-run tokens now name it), the gateway's transcript tap writes to that organisation's transcript, start-up recovery covers every organisation the server holds, and a webhook fires in its schedule's organisation. Agents carry their organisation: `RemoteAgentRuntime` records it on each agent and in the hub's binding, and the agent routes answer only for the caller's organisation. A local install is unchanged. New: the `inProcessOrgs` option gives other organisations a runner on this machine.
- 82edb15: A run that a schedule sent to a person's machine starts its agents there or not at all, never on another runner. The runner list says whether each machine accepts scheduled runs and whether it is kept awake. A runner's change of its unattended setting is seen at once by the schedules that target it, a hosted fallback is checked against the organisation's limits and the agents' credential modes, and organisation engines now see the runner registry (they did not before).
- f201b6b: Add the secret broker. `SecretBroker` answers a runner's `secret.request` for the references one spawn named, scoped to the organisation, run and agent the hub recorded, with values only for hosted runners; each value is masked on the server before it is handed over. `RemoteAgentRuntime` applies the credential placement rule before it sends a spawn. In the runner, `LinkedRunner` resolves references locally unless it is hosted (then it asks the broker for one spawn at a time and forgets the values), keeps a masking set of every secret value it held and applies it to everything it publishes, and `LocalSecretSource` resolves references from the environment or a directory of files.
- 018eb5d: The hub steers each runner of a user's machine to a version: it puts the policy in `welcome`, asks for an update with `update.available` (a version only), keeps what the runner reports, and gives a runner below the minimum, or one restarting to update, no work. `decideUpdate` picks the version from the organisation's policy (auto, approve, pinned; channel) and the deployment's staged rollout (percentage fixed per runner, stop); it never moves a runner to an older version. Version comparison (`compareVersions`) is shared by the control plane, the runner and the launcher.
- 5788999: Several control-plane replicas on one Postgres database. A run is driven by one replica at a time (a lease row with an expiry and a fencing token); a replica that dies or shuts down hands its runs to the others, which recover them as after a crash. Runners may connect to any replica: the others see them, send them control requests and A2A streams, hear their events, and serve an agent's call for a run they drive; revoking a runner ends its link everywhere. Event streams on any replica see events appended by any other. Replicas talk through a small `ReplicaBus` port, on Postgres `LISTEN/NOTIFY` first (the embedded database's own notifications in tests). Start with `--replicas` (`KRAMA_REPLICAS=1`) and a database URL; a local install is unchanged. The server answers `/healthz` and `/readyz`, and the Helm chart takes `replicaCount` above 1 with probes, a rolling update and a PodDisruptionBudget.
- b73ec05: A run whose agent waits for its owner to approve it on the runner's machine says so. The hub's runtime tells the run (`onConsent`, `runConsentOf`), waits for the runner's `consent.updated` and starts the agent when the person approves, or fails with a plain sentence if they decline or nobody answers. A spawn for a run nobody started at the machine is marked `unattended`. `Run.consent` carries the short code, the agent's name and, for administrators, the digest, source and what it asks for; the run page shows "Waiting for your approval on <machine>: run `krama runner approve 7KQ-2PD`".
- c260312: Workspaces are read through the runner. The engine gets a `WorkspaceBrowser` port (workspaces of a run, tree, file read by range, git status, diff). The hub answers it with the protocol's `workspace.*` requests (`RunnerWorkspaceBrowser`) and the runner answers them in `LinkedRunner` (`WorkspaceFiles`): a path stays relative, never leaves the workspace after links are followed, names Windows opens as devices or streams are refused, and every answer is bounded. The workspaces API uses the port instead of the server's disk, with the same routes and answers; `path` of a workspace is now the runner's own name (`runs/<run>/shared`), not a path on its disk, and an unreachable runner answers 503. `workspace.read` may carry `modifiedAt`, from which the API builds its `ETag`.

### Patch Changes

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
- Updated dependencies [777e088]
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
- Updated dependencies [14246f0]
- Updated dependencies [275884c]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
