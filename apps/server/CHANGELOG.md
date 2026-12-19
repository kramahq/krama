# @kramahq/server

## 0.2.0

### Minor Changes

- 86756d9: Audit records can leave the instance and still be checked (#60). When a run ends its transcript is sealed: the position and hash it ended at go on the control chain (`transcript.sealed`), and `GET /runs/{id}/transcript/verify` checks the seal, so a transcript cut short at the end fails with `seal_mismatch` even when its stored head was moved back too. `GET /runs/{id}/transcript/export` and `GET /audit/export?from&to` give a gzipped bundle (`manifest.json`, the records in order as NDJSON, `blobs/<sha256>`). `POST /audit/verify` checks a bundle against itself and against this server; `krama audit verify <file>` checks one offline and names the record where it breaks.
- 656092b: Autoscaling of the sandbox pool. A pool controller sizes each organisation's warm pool from its recent sandbox starts, the runs waiting and its concurrent-runs quota (held to a cap per organisation and one for the platform), grows at once and shrinks to nothing only after demand stayed low. It runs on one replica at a time (a named leader lease on the database) and each round is idempotent. Sandbox pods carry the organisation's class resources, a priority class (the pods of a warm pool give way first), tolerations and a node selector for a dedicated sandbox node pool, and annotations the cluster autoscaler and Karpenter read, so nodes scale without Krama owning them; a run takes a sandbox of its own when a pool has nothing warm yet. Metrics at `GET /metrics` (`KRAMA_METRICS=1`, a bearer token beyond loopback): queue length, warm, active and pending sandboxes per organisation, and the time to a sandbox.

  The dense tier, optional and off by default: an organisation's administrator can choose to have its runs share one long-lived sandbox of its own (or a small fixed set) where the platform offers it, as separate processes and workspaces. It never holds another organisation's run, stays inside the organisation's namespace and network policy, has a limit of runs a pod, and falls back to a sandbox per run when full. A run in a dense sandbox is given back by stopping its agents and cleaning its workspace, not by deleting the pod. Hosted runs now ask for their sandbox in their own organisation.

  New operations `getOrgSandboxes` and `setOrgSandboxes`.

- c4f0b0e: Add the command line: `krama serve` starts the server (`--pack` loads a pack folder, `--database-url` uses Postgres, `--recovery` chooses what happens to interrupted runs), and `status`, `packs`, `run`, `runs`, `runs show`, `stop`, `pause`, `resume`, `inbox`, `decide` and `pack validate` work against a running server. The package installs both `krama` and `kramahq`. The server package is now published so that the command line can install it.
- 8e93198: Agents on different runners can call each other directly (native delegation across placements). An orchestrator in a hosted sandbox can call coding agents on a person's machine: the caller's runner gives it a loopback address for the other agent, and the control plane relays the call to the runner that holds it.

  - **Protocol:** a new feature, `relay.agent`. A runner may open a stream to an agent of the same run (`target: { kind: 'agent' }`, bound to the calling agent), and a spawn may mark a peer `relay`. The control plane relays only between agents of one run and one organisation that the caller's spawn named as peers. Only the calling agent's runner needs the feature; an older runner can still be called.
  - **Never sent twice:** a relayed send keeps the rule of ADR-0030 across both links. After a reset on either side the calling agent is told the outcome is uncertain and reads the task instead of sending again.
  - **Transcript:** a relayed call is recorded once in the run's transcript, with the calling and the called agent, their runners and the organisation.
  - **Placement:** agents that call each other still share a runner when one can take them all. When none can, they are placed apart and the placement reasons say which calls are relayed; if the caller's runner is too old to ask for the relay, the run is refused as before and the message names the runner to update.
  - **When a runner is away:** a call to an agent whose runner is not connected is refused undelivered, with how long the run still waits for that runner.

- 117e152: A decision can be snoozed and handed on, and a run can be resumed with a note (#23). `POST /decisions/{id}/defer` keeps a pending decision out of the default inbox view until a time (in the future, before its deadline, at most 30 days ahead); it stays answerable and the run keeps waiting. `POST /decisions/{id}/reassign` replaces who may answer it and notifies them (`decision.reassigned`); an approver may hand on only a decision that is theirs, an operator any. `GET /decisions?deferred=false|true` filters snoozed ones. `POST /runs/{id}/resume` now passes its `context` to the orchestrator as a note and records it in the run transcript. All three are on the control audit chain. The inbox has a Snooze menu and a "Snoozed" list, "Hand to someone else" is under "More options", and a run can be resumed with a note.
- 8436ec9: `krama-demo --remote-runner` runs the walking-skeleton pack with its agents in a separate process: it serves the API on a loopback port with the development runner endpoint, prints the `krama-runner connect --dev` command that starts the runner (with the demo backend and agent script), waits for it to connect and then runs the pack. The timeline also shows when a runner connects, resumes or is reset.
- d3ab622: External agents can be configured in a running server (issue #29). The policy file's new `externalAgents` section sets,
  per agent origin, how Krama authenticates (a bearer token or OAuth 2.0 client credentials) and which TLS material it
  presents or trusts (mutual TLS, a private CA), and for every external agent the proxy and which signed agent cards are
  trusted (`keys`, `requireSigned`, `allowJku`). Every credential is a secret name resolved at start through the secret
  resolver (`KRAMA_SECRET_<NAME>`, then the built-in organisation's secrets) and masked from then on; a name that is not
  set stops the start. See docs/external-agents.md.
- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- 0b45558: Hosted sandboxes connect over the WebSocket. `GET /api/v1/runners/connect` exists whenever a provisioner is configured and takes the one-time join token as the bearer credential: the hub checks it before the upgrade (`peekJoin`) and admits the runner as `hosted` for its one run; an admin token is accepted only with `--dev-runner-connect`. The runner container dials with `@kramahq/runner-ws`, and the Docker adapter allows a plain `ws://` address on the container network. The token works once, so a runner whose link is lost exits (M13.3b replaces this with runner identity).
- 270739b: Runs of chosen packs can run in sandboxes. `--provisioner docker` (`KRAMA_PROVISIONER`) with `--runner-image`, `--hosted-packs` and the engine address gives each such run a sandbox container through the Docker provisioner, started before the run's first agent is placed and removed when the run ends or the server stops; orphans of an earlier server are removed at start. Local installs keep the in-process runner by default.
- f8cfbe0: Sign-in hardening. A sign-in whose provider does not send `email_verified` is refused (`email_verification_unknown`) unless the connection opts in with the new `trustUnverifiedEmail` setting (default `false`, in the API and the identity file); an address marked unverified is always refused. Every call Krama makes to an identity provider (Discovery, JWKS, token, UserInfo) goes through an address guard that refuses private, loopback, link-local, multicast, reserved and cloud-metadata addresses in IPv4 and IPv6 (including IPv4 carried in IPv6), for literal addresses and for every address a name resolves to, and never follows a redirect; loopback is allowed only when the server itself runs on loopback. An issuer at such a literal address is refused when a connection is saved.
- 65ecec1: The identity key is checked at start, and can be rotated (issue #90). The database records the fingerprint of the key
  its secrets are sealed with; a server holding another key (a replica that made its own `identity.key`, say) is refused
  with what to do instead of starting and failing to read the others' secrets. Starting with the new key in
  `KRAMA_IDENTITY_KEY` and the old one in `KRAMA_IDENTITY_KEY_PREVIOUS` seals every value again with the new key in one
  transaction: provider credentials, sessions' ID tokens, sign-in attempts, the authorization server's artifacts and
  signing keys, and each organisation's secrets and Vault token. `SecretBox` opens with previous keys; migration 0012
  adds the rotation's row-level security exception. See docs/identity-key.md.
- f8cfbe0: Identity lives in the database. People, organisation memberships, provider connections, sign-in sessions and sign-in attempts are stored by the store (migration `0005_identity`), so a restart keeps everyone signed in and several server replicas can share one database: a sign-in begun on one replica is finished on another, and signing out on one ends the session on all. The engine gains `SessionStorage` and `SignInAttemptStorage` ports with contract suites; the store adds `PgIdentityDirectory`, `PgSessionStorage` and `PgSignInAttemptStorage`, which the server uses by default, with `identity.json` synchronised in at start as a seed for self-hosted installs.

  Every identity table is under forced row-level security. Connections, their email domains and memberships follow the organisation of the transaction like every tenant table; the lookups sign-in makes before it knows an organisation (connections by email domain, a person by issuer and subject, a session by the digest of its cookie) are narrow exceptions, each opened by a setting that names exactly what is looked up, and tested not to show another organisation's data. Provider credentials, ID tokens and sign-in attempts are stored encrypted with AES-256-GCM, bound to their row (`KRAMA_IDENTITY_KEY`, else a key made under the server's home; replicas must share it); credentials from the identity file are stored only as a reference to their environment variable or key file. Sessions and attempts are stored under the digest of their cookie value, the CSRF token is derived from the cookie rather than stored, and ended sessions and expired attempts are removed as they are found and every ten minutes.

- 3af2ec6: Calls to identity providers and secret managers can go through an outbound proxy, and can reach named private hosts.
  The policy file's new `integrations` section (or `KRAMA_INTEGRATIONS_PROXY`, `KRAMA_INTEGRATIONS_NO_PROXY`,
  `KRAMA_IDENTITY_PRIVATE_HOSTS`, `KRAMA_SECRETS_PRIVATE_HOSTS`) sets a proxy (`none` by default, `env`, or a URL with
  `noProxy`; the proxy is then the control point) and, per integration, a private-network allow-list of host names,
  `*.domain` wildcards, addresses or networks. A listed host may resolve to a private, loopback or link-local address;
  a metadata address is never opened, and agents are never affected. The start-up output names both, and a Vault
  setting on the list is marked `privateNetwork: true` on the control chain. See docs/integrations-egress.md.
- 411286f: Node 24 or later is required. The container images are built on Node 24, and the checks run on Node 24 only.
- ecf2221: Sign-in with an organisation's own identity provider (ADR-0038) and the six roles per organisation (ADR-0014). `orgRole` is the ladder `viewer`, `requester`, `approver`, `author`, `operator`, `admin`, and memberships hold it; the server ranks route requirements against the contract's ladder. The server is an OpenID Connect relying party for any standard provider by configuration (Discovery, authorization code with PKCE, `state`, `nonce`, the `iss` response parameter, ID tokens checked against the provider's JWKS, one exact redirect URI, RP-initiated logout), built on `openid-client` and `jose`. A browser gets only an `HttpOnly`, `Secure`, `SameSite=Lax` session cookie; tokens stay on the server, and requests that change something with the cookie need the session's CSRF token. Each organisation connects providers (issuer, client, `client_secret_basic` or `private_key_jwt`, scopes, allowed email domains, a default role for just-in-time membership, optional claim to role mapping) through the admin API or a self-hosted `identity.json`; people pick an organisation per request with `X-Krama-Org`. The engine has an `IdentityDirectory` port with a contract suite; the server keeps it in memory for now. The static local token works as before.
- 485e3c1: Quotas per organisation (ADR-0036). Each organisation has limits for active runs, runs per day, hosted sandbox minutes per month, stored bytes and connected runners; a local install and the built-in organisation are unlimited unless a limit is set, and a hosted deployment sets defaults with `quotas` in `policy.json` or `KRAMA_QUOTA_*`. A run over the concurrent limit is created in the new `queued` state and starts, oldest first, when a run ends or the limit is raised; a run over a hard limit is refused with the `quota_exceeded` problem code and a plain sentence. Usage is kept in counters (new `org_quotas` and `org_counters` tables under row-level security), so reading it scans nothing. `GET /orgs/{orgId}/usage` shows an organisation's administrators their numbers against their limits, `PUT /orgs/{orgId}/quotas` lets platform administrators (the local token, or people named in `platformAdmins` or `KRAMA_PLATFORM_ADMINS`) change them, uploads are refused over the storage limit, and the runner hub turns away a runner over its organisation's limit. The web app shows a queued run in plain words and has a Usage & limits page for administrators.
- 96f3213: Each organisation has its own secret store (M13.4c). Named secrets (API keys, cloud credentials, other values) are sealed with AES-256-GCM under a key derived for the organisation from the deployment key, bound to the organisation and the secret's name, and kept apart by forced row-level security. An organisation can instead keep values in HashiCorp Vault (KV v2, reached through the same egress guard as identity providers). The hub's secret broker reads this store for every organisation, so hosted agents get the organisation's own credentials; the built-in organisation still resolves from the environment first and may use the store too. Each use sets "last used" and is recorded on the control chain by name, never by value.

  New routes: list and read names (operators), add, replace, delete and check a secret and choose where secrets are kept (administrators). Values are write-only and never appear in an answer. The web app gains Settings, Credentials: a short list and one form to add a key for end users, with variable names, who set what and where values are kept behind Details for administrators.

- 734d110: Per-organisation storage outside the database. Artifact bytes, audit and transcript blobs, installed packs, the agent pool and git mirrors and checkouts each live under `<home>/orgs/<orgId>/` (`artifacts`, `audit-blobs`, `packs`, `agent-pool`, `sources`), so identical content in two organisations is two files and a mirror is never shared (a private repository one organisation can fetch is never served to another). The transcript recorder is one per organisation, writing to that organisation's ledger and blobs. `FsArtifactRoot`, `FsAuditBlobsRoot`, `OrgSources`, `OrgTranscripts` and `perOrg` are the roots; the server drops its `singleOrg` wrappers, so `portsForOrg` works for any organisation it knows (`krama.orgs`) and answers `org_unavailable` for any other without making a directory for it. Packs and agent definitions that ship with the build stay shared and read-only. What an older server kept at `<home>/artifacts`, `audit-blobs`, `packs`, `agent-pool` and `sources` moves into `org_local`'s place at start-up (a rename, safe to run twice, with git work-tree links rewritten). The isolation contract suites now cover blobs, transcript and packs.
- 844def6: Organisations in the database. Every tenant-owned table has an `org_id`; migration `0004_organizations` adds an `organizations` table, moves everything a database already holds into the built-in `org_local`, and puts row-level security on every tenant table (`FORCE ROW LEVEL SECURITY`, a policy keyed on the transaction's `app.org_id`), so a query without an organisation sees nothing. The store, event log, memory and audit ledger are roots whose `forOrg` hands out one organisation's view; each runs its statements in a transaction that sets the organisation, and drops to the plain role `krama_app` first when the connection is a superuser (as PGlite's is). Hosted operators should connect as a plain role that owns the tables. The timer loop claims due jobs of every organisation in one fair statement (`TenantStore.allOrgJobs`). Audit chains are now per organisation.
- 44d5f87: Organisations. The contract has an `Organization` resource with `org_` ids and the built-in `org_local`; a principal belongs to organisations with roles in each, and `/me` reports the organisation the caller acts in and their memberships. In the engine, every port that holds tenant data hands out one organisation's view (`forOrg`), and the use cases of an engine act in one organisation. A local server holds `org_local`, and its static token is an admin there.
- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- 22de121: A People page under Manage, for administrators. It lists everyone who has signed in to the organisation with the role each holds, and an administrator changes a role from there: the dialog says what the person gains or loses before anything is changed, and the only administrator cannot be made something else. The ids, dates and what each role may do are behind "Details". New routes `GET /members` and `PATCH /members/{userId}` (administrators only) back it; the identity directory gains `members(orgId)`.
- d26503f: A schedule's target (its machine, or the hosted sandbox it fell back to) becomes the placement request of the run it starts and is recorded in the run's placement. An agent whose runner was named (by a schedule or by the run) starts there or not at all; one placed automatically is placed again only while nothing of the run has started. A refusal caused only by an offline runner reports `runnerOffline`, and a run started by a schedule, webhook or event is then created unplaced instead of refused.
- 46614be: Agents start where their run's placement decided. A pack may state `placement` in `krama-pack.yaml` (`default`, `orchestrator`, per agent id); creating a run decides each agent's place, records it on the run with the reason, and refuses a run that cannot be placed with a plain explanation. The runtime's `place` follows the recorded decision (the run's own sandbox for hosted agents; a run whose runner is away is placed again only while nothing of it has started). `--hosted-packs` and the development `preferClientRunner` are deprecated aliases for a server-wide `hosted` default and the `preferClient` policy. New `--hosted-auto` (`KRAMA_HOSTED_AUTO`) lets automatic placement host agents that have an organisation credential.
- 270dfdd: A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.
- 9769346: Runner API gaps the Machines pages found (#110). A machine can be renamed by its owner or an administrator (`PATCH /runners/{id}`, audited as `runner.renamed`; a revoked one keeps its name). An enrolment token nobody used can be revoked by an administrator (`POST /runner-enrolments/{id}/revoke`, state `revoked`, audited); a used one is refused with `409`, and a revoked token is never spent. `RunnerSummary.lastSeenAt` says when the service last heard from a machine: the record keeps it when its link goes quiet, so "Offline since" survives a server restart. For administrators a runner also shows `link` (state, session, when its runs stop waiting) and `runs` (the runs it holds agents of on this replica, with its lease on each). The web app has Rename on a machine, Revoke on an unused token, and these details under "Details". The mock serves both operations, and `POST /__mock/runners` takes any runner field to show a state.
- c9728c7: Krama is now the OAuth authorization server for its runners (ADR-0038), built on `oidc-provider`: RFC 8414 metadata and a JWKS with rotating signing keys (encrypted at rest under the identity key), authorization code with PKCE (S256 only) and loopback redirects (RFC 8252), the device grant (RFC 8628), `client_credentials` with `private_key_jwt`, revocation, and registration of a runner's own key (RFC 7591) only with an approved attach or a one-time enrolment token. Access tokens are 15-minute JWTs (RFC 9068) for the runner connect endpoint, bound to the runner's key with DPoP (RFC 9449; proofs checked for method, address, age, replay and token hash). `RunnerAuth.verifyRunnerAccess(request)` is what the connect endpoint calls. An approval page asks the signed-in person "Attach this computer to this organisation?" (role `operator` or higher by default, set per organisation). Runners are principals of an organisation, owned by the person who attached them, stored under row-level security (migration 0007); the API lists them (`/runners`: administrators see all, anyone else their own), revokes them (the live link is closed through `RunnerHub.revoke`) and manages the organisation's runner settings and single-use, hour-long enrolment tokens (off by default). Attach, enrolment, token failures, key rotation and revocation are on the organisation's audit chain.
- 14246f0: Agents on another machine work fully. Download links in tool results name the agent's own stand-in (`krama-standin://endpoint/artifacts/...`), and the stand-in resolves them to its loopback address, so a link works wherever the agent runs. Attached files are no longer copied on the server's disk: a spawn lists them (`inputs`, behind the feature `spawn.inputs`) and the runner fetches each by reference through its link into the run's shared workspace, checking size and sha256, under the same `inputs/<name>` paths and manifest. A workspace has one id everywhere: `shared`, or the agent's directory name, which is now also what `RunnerAgent.workspaceId` carries (it was a relative path).
- a777494: Add `GET /api/v1/runners/connect`, upgraded to a WebSocket, so a runner on another machine or process can connect to the control plane. It is development only until runner identity arrives (ADR-0038): it does not exist unless the server starts with `--dev-runner-connect` (or `KRAMA_DEV_RUNNER_CONNECT=1`), it accepts only an admin bearer token of the caller's organisation (never a cookie or a token in the address), treats the runner as kind `client` and takes its id from `X-Krama-Runner-Id`. It refuses browser origins, limits messages to 1 MiB plus headroom, allows two sockets per runner and 256 in all, pings every 20 s and cuts a silent socket after 60 s. With the flag, agents start on a connected client runner in preference to the in-process one.
- 275884c: A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

  The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.

- 43347c8: Add `@kramahq/runner-hub` (ADR-0035): the control plane's end of the runner link. `RunnerHub` keeps the registry of connected runners (organisation, kind, capabilities), serves bundles, and answers agents' MCP calls and events only for an agent it asked that runner to start for that run, adding the run's credential on the server side so no token crosses the link. `RemoteAgentRuntime` is the engine's `AgentRuntime` on runners: it maps a `SpawnSpec` to the protocol's spawn (a bundle by digest, stand-in references for the endpoints and peers, secrets by reference, the overlay checked against the deny-list and the organisation's allow-list) and starts, stops, restarts and lists agents by control requests. Agents have a hub address (`http://<agent instance>.agents.krama.invalid`) that the gateway reaches through the hub's transport; A2A sends, cancels and replies are opened once (named by their message id), reads may be opened again.

  The server starts every agent through a runner: an in-process runner connected to the hub over the in-memory link, so a local install exercises the same protocol code as the hosted service. The direct path to the process runtime is gone. Secrets that a caller's external sub-agents need are now bound by reference in its definition instead of passed as values. An orchestrator stopped while its agent was still starting no longer waits for its first turn forever.

- eccd8f5: Add the one-command runner installers: the server serves `GET /install.sh` and `GET /install.ps1` with its public URL written in (`--public-url`), downloading the runner from `--runner-release-url` (default: the project's releases), checking its SHA-256 and installing it in the user's own folder without administrator rights.
- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- 78d4dc7: Runs work in every organisation, not only the built-in one. The orchestrator runner, the MCP endpoint and the event collector act through the engine and ports of the organisation of the run they serve (their per-run tokens now name it), the gateway's transcript tap writes to that organisation's transcript, start-up recovery covers every organisation the server holds, and a webhook fires in its schedule's organisation. Agents carry their organisation: `RemoteAgentRuntime` records it on each agent and in the hub's binding, and the agent routes answer only for the caller's organisation. A local install is unchanged. New: the `inProcessOrgs` option gives other organisations a runner on this machine.
- 82edb15: A run that a schedule sent to a person's machine starts its agents there or not at all, never on another runner. The runner list says whether each machine accepts scheduled runs and whether it is kept awake. A runner's change of its unattended setting is seen at once by the schedules that target it, a hosted fallback is checked against the organisation's limits and the agents' credential modes, and organisation engines now see the runner registry (they did not before).
- ba6b185: Organisations choose how their runners update (automatic, with an administrator's approval, or pinned) and the release channel in the runner settings. A platform administrator sets the deployment's rollout through `/runner-rollout`: the minimum version (a runner below it connects only to update), the recommended version per channel, a staged-rollout percentage and a stop. The runner list shows each runner's version, update state and backends with the provider CLI versions. The rollout is kept in `runner-rollout.json` in the home folder.
- 44280d8: `--provisioner kubernetes` (with `--runner-image`, `--runner-control-url`, `--kubeconfig`, `--k8s-mode` and the `KRAMA_K8S_*` variables) places hosted runs on Kubernetes through `@kramahq/provisioner-kubernetes`, one namespace per organisation sized by its `concurrentRuns` quota.
- a60adc9: The server records the workspace changes a runner uploads after each agent turn: bodies by hash in the audit blob store of the runner's organisation, and each turn as a `workspace.changes` record in the run's transcript, tied to the step that sent the message. The runs API reads them back (`/runs/{id}/changes`). The attach approval page and the runner's connect command say what is uploaded (transcript, tool calls, usage, workspace changes up to the size limit) and what never is (secret values, CLI logins, files outside the workspace) from one text in the protocol package.
- 5788999: Several control-plane replicas on one Postgres database. A run is driven by one replica at a time (a lease row with an expiry and a fencing token); a replica that dies or shuts down hands its runs to the others, which recover them as after a crash. Runners may connect to any replica: the others see them, send them control requests and A2A streams, hear their events, and serve an agent's call for a run they drive; revoking a runner ends its link everywhere. Event streams on any replica see events appended by any other. Replicas talk through a small `ReplicaBus` port, on Postgres `LISTEN/NOTIFY` first (the embedded database's own notifications in tests). Start with `--replicas` (`KRAMA_REPLICAS=1`) and a database URL; a local install is unchanged. The server answers `/healthz` and `/readyz`, and the Helm chart takes `replicaCount` above 1 with probes, a rolling update and a PodDisruptionBudget.
- 0ecb857: Tool catalogue follow-ups (#145). `POST /tools/{id}/render` takes an optional `os`: for an agent on Windows, a tool started through a command shim (`npx`, `npm`, `pnpm`, `yarn`) is written as `cmd /c npx ...` in every backend's shape; the tool page has a "Windows machine" choice for it. The mock API serves the tool routes with sample tools, so the Tools pages work under `pnpm dev:ui`. On a touch screen the shared back link and the options of a segmented control are 44 px tall.
- 2703782: Serve the web app from the server. `krama serve` serves the built app at its own address and prints a sign-in link (`--ui-dir`, `--no-ui`, `--print-link`). The web app gains a sign-in page, a schedules screen, and a Live view of a run that shows the team at work, lets you answer on the spot and replays the run.
- c260312: Workspaces are read through the runner. The engine gets a `WorkspaceBrowser` port (workspaces of a run, tree, file read by range, git status, diff). The hub answers it with the protocol's `workspace.*` requests (`RunnerWorkspaceBrowser`) and the runner answers them in `LinkedRunner` (`WorkspaceFiles`): a path stays relative, never leaves the workspace after links are followed, names Windows opens as devices or streams are refused, and every answer is bounded. The workspaces API uses the port instead of the server's disk, with the same routes and answers; `path` of a workspace is now the runner's own name (`runs/<run>/shared`), not a path on its disk, and an unreachable runner answers 503. `workspace.read` may carry `modifiedAt`, from which the API builds its `ETag`.

### Patch Changes

- bad7964: An agent change or uninstall is now blocked only by running agents of the same organisation. Agents of other organisations that use the same definition id no longer block it, and no longer reveal that they exist.
- c260312: An agent's by-reference artifact reads go through its stand-in and the hub. A spawn grants the `artifacts` endpoint when the control plane has an address for it; the hub checks the call against its record of the agent, the run and the grant as it does for MCP and events, and the runner sends it as a read that may be repeated.
- 656092b: Helm chart and runbook for the sandbox node pool: values for the node selector and tolerations, the PriorityClasses (active above warm), pool autoscaling, the dense tier, classes and metrics, a RuntimeClass `scheduling` block so a sandbox lands only on gVisor-capable nodes, and RBAC for a run's place in a dense sandbox. The runbook explains the cluster autoscaler and Karpenter set-up.
- af763b5: The git home over real https and ssh remotes. An ssh command the operator configured with `core.sshCommand` (for a key
  of Krama's own, or a `known_hosts` file) is now used for the git home's fetch and push, as installed sources and the
  authored push already did; before, the git home replaced it with a plain `ssh -o BatchMode=yes`. A push now has one
  deadline (45 s) for all its network steps, because it answers an HTTP request; before, each step had 45 s of its own.
  A credential stored as `Bearer <token>` is sent as a bearer token (Azure DevOps with a Microsoft Entra token). The
  password part of a `user:password` credential is masked and scrubbed on its own as well. Configuration the operator
  passes to git in the environment (`GIT_CONFIG_COUNT`) is kept instead of being replaced by the credential header. An
  ssh host whose key is not known says so, and what to do. What to store for GitHub, GitLab, Bitbucket, Azure DevOps,
  self-hosted hosts and ssh is in `docs/git-home-hosts.md`.
- 4b70ddc: Packs given with `--pack` are loaded before interrupted runs are recovered, so a run of one is no longer blocked with
  "Pack not found" after a restart. `krama-demo --help` prints the usage instead of running the demo.
- d1d4a12: Titles derived from a request or a question are cut at a word boundary and end in an ellipsis. The server serves the web app's preview frame for agent-written HTML with its own sandboxing Content-Security-Policy.
- fe35ec6: With several replicas, a server no longer removes a sandbox just because it does not hold it. A sandbox (and a place in a dense pod) is an orphan only by shared state: its run ended or is gone, or a run that should be driven has had no live lease for a long while. One replica at a time reaps (a lease on the database), a new replica leaves what others drive alone, and nothing is removed if the shared state cannot be read. A single server behaves as before.
- 3606ebe: A request made with a session cookie reads its session, the person and their memberships in one database transaction
  instead of three: 5 round trips instead of 12 on Postgres (issue #91). `SessionStorage` gains an optional
  `useWithPerson`, which the database storage implements; memberships are still read on every request, so a revoked role
  counts at once. A test counts the round trips of the hot paths (docs/database-round-trips.md).
- 091d128: Split `@kramahq/agents` in two (ADR-0037). `@kramahq/gateway` holds the A2A gateway the server uses to talk to agents: codec, egress policy, card trust, auth and interactions. `@kramahq/agent-runtime` holds what starts and supervises wrapper agents on one machine: the process manager, port allocator, process ledger and orphan reaping, process-tree stop, workspaces, direct launch on Windows, the config builder, backend descriptors and their registry, `krama doctor` checks and the backend scaffold. The agent runtime imports nothing of the control plane, so every runner can use it; it has its own types for agents, spawn requests and backend descriptors, and the server adapts it to the engine's `AgentRuntime` port. Behaviour does not change. `@kramahq/agents` is no longer published; import from the two new packages instead.
- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [cdc22b8]
- Updated dependencies [c260312]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [981a26e]
- Updated dependencies [c4f0b0e]
- Updated dependencies [7c4940c]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [bad7964]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [032f6e1]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [0b45558]
- Updated dependencies [c9e42a0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [65ecec1]
- Updated dependencies [f8cfbe0]
- Updated dependencies [c4f0b0e]
- Updated dependencies [e06d9e5]
- Updated dependencies [5c03fba]
- Updated dependencies [777e088]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [4fc4a54]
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
- Updated dependencies [46614be]
- Updated dependencies [564b710]
- Updated dependencies [14ca32c]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [14246f0]
- Updated dependencies [7bff8b8]
- Updated dependencies [ed88cf6]
- Updated dependencies [275884c]
- Updated dependencies [a215e49]
- Updated dependencies [43347c8]
- Updated dependencies [c9728c7]
- Updated dependencies [c9728c7]
- Updated dependencies [eccd8f5]
- Updated dependencies [37f313a]
- Updated dependencies [c260312]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [3037835]
- Updated dependencies [f4ed4cf]
- Updated dependencies [78d4dc7]
- Updated dependencies [fe35ec6]
- Updated dependencies [68bcd4c]
- Updated dependencies [82edb15]
- Updated dependencies [f201b6b]
- Updated dependencies [1dec7e7]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [a60adc9]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [091d128]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0
  - @kramahq/builder@0.1.0
  - @kramahq/git@0.2.0
  - @kramahq/gateway@0.4.0
  - @kramahq/agent-runtime@0.4.0
  - @kramahq/runner-hub@0.1.0
  - @kramahq/runner-core@0.1.0
  - @kramahq/store@0.3.0
  - @kramahq/provisioner-kubernetes@0.1.0
  - @kramahq/orchestrator-mcp@0.3.0
  - @kramahq/pack@0.2.0
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
  - @kramahq/artifacts-fs@0.2.0
  - @kramahq/provisioner-docker@0.1.0
  - @kramahq/runner-cli@0.1.0
  - @kramahq/scheduler@0.1.0
  - @kramahq/runner-install@0.1.0
  - @kramahq/runner-ws@0.1.0
