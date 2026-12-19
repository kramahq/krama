# @kramahq/runner-core

## 0.1.0

### Minor Changes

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

- 5c03fba: Add `LinkedRunner`: the runner core on one end of the runner link. It answers `agent.spawn` (the bundle is fetched by digest and checked before use; the overlay is checked against the runner's own allow-list and the deny-list), `agent.stop`, `agent.restart`, `agent.list` and `run.release`, forwards A2A streams to the agents it started for the run they name (a refused connection is reported as not dispatched), and sends its agents' MCP calls and events through their stand-ins over the link (`LinkUpstream`). The in-process runner of a local install is one of these over the in-memory transport.
- 777e088: A runner on a person's machine has a local policy file (`runner.yaml`) that the control plane cannot read into a different value or change, and runs a bundle only after its digest was approved on the machine or its source is trusted in the policy. An unapproved spawn is held and answered `consent_required` with a short code and what the bundle asks for; approving on the machine (in any process) tells the control plane with `consent.updated`. Runs nobody started at the machine are refused unless the policy accepts them, and then only for approved digests. `LocalTrust` gives the `krama runner` commands the policy, the pending requests, approve and deny, and plain or full summaries.
- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- 14246f0: Agents on another machine work fully. Download links in tool results name the agent's own stand-in (`krama-standin://endpoint/artifacts/...`), and the stand-in resolves them to its loopback address, so a link works wherever the agent runs. Attached files are no longer copied on the server's disk: a spawn lists them (`inputs`, behind the feature `spawn.inputs`) and the runner fetches each by reference through its link into the run's shared workspace, checking size and sha256, under the same `inputs/<name>` paths and manifest. A workspace has one id everywhere: `shared`, or the agent's directory name, which is now also what `RunnerAgent.workspaceId` carries (it was a relative path).
- ed88cf6: Add `@kramahq/runner-core` (ADR-0035), the core every runner shares. It starts agents for runs through the agent runtime and gives each agent that may call the control plane a loopback stand-in for the MCP endpoint, the event sink and artifacts. A stand-in serves only the endpoints the spawn granted, takes loopback host names only, and passes on only the headers that cross the runner link, never credentials; the runner, not the agent, says who is calling. Requests go to an `Upstream`: the runner link later, or the server in the same process through `InProcessUpstream`. Events wait in a bounded spool while the control plane is unreachable and are sent in order when it is back; MCP and artifact calls wait for it up to a limit. Every outgoing frame passes through one `publish` function, which sends frames as they are for now. `krama-standin://` references in a spawn are checked against what it grants and replaced with loopback addresses, and a local policy limits backends and workspace folders. The agent runtime now reports the folder its workspaces live in (`workspaceRoot`).
- 37f313a: A runner on a person's machine can keep it awake while an agent runs, as its local policy says (`keepAwake`: `while-running`, `always` or `never`, and `keepAwakeOnlyOnMains`). It uses the operating system's own inhibitor with no native module and no administrator rights (`caffeinate` on macOS, `systemd-inhibit` on Linux, `SetThreadExecutionState` through Windows PowerShell), tied to the runner's process so nothing is left behind if the runner dies. The runner reports the state in its capabilities (`keepAwake`).
- c260312: Runs have leases on the runner. `LinkedRunner` keeps the lease each spawn grants and renews it with `lease.renew` every third of its time (and at once after a reconnect). A lease that could not be renewed in time has lapsed: the run is fenced and new A2A streams for it are refused with `lease_lapsed` until the control plane answers `held`; `released` stops the run's agents. The hub forgets stopped agents after a grace period (`RemoteAgentRuntime.sweep`), keeping where a run was so its workspaces can still be read.
- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- 3037835: A runner records what each agent turn changed in the agent's workspace and uploads it (ADR-0013). A turn starts when a message goes to an agent and ends when the agent's answers show the task finished or waiting for input (or the answer ends, the next message arrives, or the agent stops). The change is a file-level comparison (git-aware, so ignored files are not part of it) with the content of changed text files up to a size limit (default 1 MiB, which the machine's policy may lower), a unified diff, and a hash and size for larger or binary files. It leaves through `publish` (so secret values are masked), waits in a bounded spool while the control plane is away, and is sent as bodies by hash followed by one `workspace.changes` event. Turn it off with `changes: { enabled: false }`.
- f201b6b: Add the secret broker. `SecretBroker` answers a runner's `secret.request` for the references one spawn named, scoped to the organisation, run and agent the hub recorded, with values only for hosted runners; each value is masked on the server before it is handed over. `RemoteAgentRuntime` applies the credential placement rule before it sends a spawn. In the runner, `LinkedRunner` resolves references locally unless it is hosted (then it asks the broker for one spawn at a time and forgets the values), keeps a masking set of every secret value it held and applies it to everything it publishes, and `LocalSecretSource` resolves references from the environment or a directory of files.
- 84aec31: The runner updates itself, driven by the server and verified by the runner. A small launcher (the installed `krama`) starts the current version from `runner/versions/<v>/`, switches to a newer one the runner unpacked, and goes back to the previous version when the new one does not connect and pass its health check within two minutes. The runner builds the release address itself from a fixed host, checks the minisign signature of the release manifest against a key built into the program and the SHA-256 of the file, never goes to an older version, stops taking new runs, lets active runs finish within ten minutes and restarts. `scripts/release-sign.mjs` signs and publishes a release in the pipeline (the key comes from the environment). The install scripts check the signature of `SHA256SUMS`. Wrappers pinned by a backend descriptor are installed by the runner into its own folder on first use with the user's npm, and the provider CLI versions are reported.
- c260312: Workspaces are read through the runner. The engine gets a `WorkspaceBrowser` port (workspaces of a run, tree, file read by range, git status, diff). The hub answers it with the protocol's `workspace.*` requests (`RunnerWorkspaceBrowser`) and the runner answers them in `LinkedRunner` (`WorkspaceFiles`): a path stays relative, never leaves the workspace after links are followed, names Windows opens as devices or streams are refused, and every answer is bounded. The workspaces API uses the port instead of the server's disk, with the same routes and answers; `path` of a workspace is now the runner's own name (`runs/<run>/shared`), not a path on its disk, and an unreachable runner answers 503. `workspace.read` may carry `modifiedAt`, from which the API builds its `ETag`.

### Patch Changes

- c260312: An agent's by-reference artifact reads go through its stand-in and the hub. A spawn grants the `artifacts` endpoint when the control plane has an address for it; the hub checks the call against its record of the agent, the run and the grant as it does for MCP and events, and the runner sends it as a read that may be repeated.
- 4fc4a54: A long A2A task that stays quiet for more than five minutes is no longer cut by the HTTP client's default body timeout. The runner's loopback client to its agents and the gateway's client to agents it reaches directly set `bodyTimeout: 0` and an explicit `headersTimeout`; a hung agent is found by the gateway's inactivity timer, the step's deadline and the agent's status.
- Updated dependencies [c4f0b0e]
- Updated dependencies [cdc22b8]
- Updated dependencies [c4f0b0e]
- Updated dependencies [7c4940c]
- Updated dependencies [8e93198]
- Updated dependencies [bad7964]
- Updated dependencies [71e53d2]
- Updated dependencies [777e088]
- Updated dependencies [8387cff]
- Updated dependencies [14246f0]
- Updated dependencies [ed88cf6]
- Updated dependencies [275884c]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [cc5a6a9]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [84aec31]
- Updated dependencies [091d128]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/agent-runtime@0.4.0
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
