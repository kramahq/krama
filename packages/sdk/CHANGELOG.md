# @kramahq/sdk

## 0.2.0

### Minor Changes

- deeaf88: Add the agent catalogue: the agent pool found by what an agent is for. `GET /agent-catalogue` searches in plain words
  and ranks the answer; each agent says what it needs, what it can change, what it costs to run and whether it can run
  here. Four reviewed agents ship with Krama (web researcher, library documentation researcher, reviewer, writer) and
  the agents an organisation installed from git are listed beside them. Nothing is allowed by being listed: an
  administrator allows or blocks an agent, and each decision is audited. In the Studio a catalogue agent is added to a
  team with `{ kind: 'catalogue' }`: an installed agent as its git source pinned to its commit, a reviewed one written
  whole into the pack, so the pack runs on another instance with no catalogue. `POST /agents/match` is unchanged.

  The reviewed agents are kept in git (`kramahq/krama-packs`, `agents/`) and a team that adds one refers to the commit it is pinned to.

- a208a77: Finish the git home's agents. An independent agent kept in the git home is changed in the app
  (`PUT /git-home/agents/{id}`: description, model, instructions or its whole `config.json`, with a `preview` diff), as
  a commit by the person followed by the push. A pack that pins an older commit of it says an update is available
  (`home.behind` on the Studio outline, `uses[].behind` on the agent), and `POST /git-home/agents/{id}/update` moves the
  Studio packs to the newest commit in one step after a preview. The Studio change `bringIntoPack` brings an agent taken
  from git back into its pack, and `pinAgent` moves the commit a pack pins. `DELETE /git-home/agents/{id}` and
  `DELETE /git-home/repositories/{name}/packs/{pack}` remove an agent or a pack from the home, refused while a pack, an
  installed agent or a run still uses it, saying which; `GET /git-home/repositories/{name}/contents` lists what a
  repository holds. `makeIndependent` on an agent taken from git elsewhere (a reviewed agent) makes an editable copy in
  the git home. A push that did not reach the remote is tried again by itself with a bounded backoff, told from the
  repository after a restart, and shown as `push.retry`.
- 7893e8a: Every agent is in the agent catalogue, as one of two kinds. An `independent` agent has a place of its own (a directory
  in git, or an address someone else serves it at) and any pack can use it by reference; an agent that is `part_of_pack`
  is written inside one pack, is listed to be read (`partOf` names the pack) and is never offered to another pack.
  `GET /agent-catalogue` now also lists the agents found in the organisation's packs and in its git home, takes a `kind`
  filter, and shows a reviewed agent's pinned git directory as its source instead of `embedded`.

  Add the git home: repositories an administrator names (`/git-home`), one the default, where what is made in the app is
  kept. A repository is shared and holds many agents (`agents/<name>/<backend>/`) and many packs (`packs/<name>/`). The
  Studio change `makeIndependent` commits an agent of a pack to a directory of its own there and rewrites the pack's entry
  to a reference pinned to that commit, so another pack can use the same agent by naming the same commit; a config is
  never copied into a second pack. A pack made in the Studio is kept there too. The app commits when a person confirms
  and then pushes as a step with a state (`pushed`, `committed_not_pushed`, `push_failed` with the reason) that can be
  tried again; nothing is forced and a failed push never loses a commit. A repository names the secret it is pushed with
  and never holds a credential.

- 86756d9: Audit records can leave the instance and still be checked (#60). When a run ends its transcript is sealed: the position and hash it ended at go on the control chain (`transcript.sealed`), and `GET /runs/{id}/transcript/verify` checks the seal, so a transcript cut short at the end fails with `seal_mismatch` even when its stored head was moved back too. `GET /runs/{id}/transcript/export` and `GET /audit/export?from&to` give a gzipped bundle (`manifest.json`, the records in order as NDJSON, `blobs/<sha256>`). `POST /audit/verify` checks a bundle against itself and against this server; `krama audit verify <file>` checks one offline and names the record where it breaks.
- 656092b: Autoscaling of the sandbox pool. A pool controller sizes each organisation's warm pool from its recent sandbox starts, the runs waiting and its concurrent-runs quota (held to a cap per organisation and one for the platform), grows at once and shrinks to nothing only after demand stayed low. It runs on one replica at a time (a named leader lease on the database) and each round is idempotent. Sandbox pods carry the organisation's class resources, a priority class (the pods of a warm pool give way first), tolerations and a node selector for a dedicated sandbox node pool, and annotations the cluster autoscaler and Karpenter read, so nodes scale without Krama owning them; a run takes a sandbox of its own when a pool has nothing warm yet. Metrics at `GET /metrics` (`KRAMA_METRICS=1`, a bearer token beyond loopback): queue length, warm, active and pending sandboxes per organisation, and the time to a sandbox.

  The dense tier, optional and off by default: an organisation's administrator can choose to have its runs share one long-lived sandbox of its own (or a small fixed set) where the platform offers it, as separate processes and workspaces. It never holds another organisation's run, stays inside the organisation's namespace and network policy, has a limit of runs a pod, and falls back to a sandbox per run when full. A run in a dense sandbox is given back by stopping its agents and cleaning its workspace, not by deleting the pod. Hosted runs now ask for their sandbox in their own organisation.

  New operations `getOrgSandboxes` and `setOrgSandboxes`.

- 981a26e: Two routes for what each agent turn changed in its workspace: `GET /runs/{id}/changes` (the files that changed and how, per turn and step, with hash and size, and which went up as a hash only) and `GET /runs/{id}/changes/content/{sha256}` (the content or the diff, only what a change set of the run names).
- 117e152: A decision can be snoozed and handed on, and a run can be resumed with a note (#23). `POST /decisions/{id}/defer` keeps a pending decision out of the default inbox view until a time (in the future, before its deadline, at most 30 days ahead); it stays answerable and the run keeps waiting. `POST /decisions/{id}/reassign` replaces who may answer it and notifies them (`decision.reassigned`); an approver may hand on only a decision that is theirs, an operator any. `GET /decisions?deferred=false|true` filters snoozed ones. `POST /runs/{id}/resume` now passes its `context` to the orchestrator as a note and records it in the run transcript. All three are on the control audit chain. The inbox has a Snooze menu and a "Snoozed" list, "Hand to someone else" is under "More options", and a run can be resumed with a note.
- 76335ae: A schedule now carries its `version` in the body, the same number as its `ETag` (`"v3"` is version 3), on a read of one schedule, on the list and in what a change returns. A client that keeps only the body can now make a conditional change with `If-Match: "v3"`; the SDK takes it as `ifMatch: 'v3'`. The UI can change a schedule: its name, request, time, time zone, budget and policies, and a change made on an older copy is refused (412) with a message that says to load the latest.
- b7d6592: Install reusable wrapper-config agents from Git through a reviewed preview and consent. Add the agent-definition lifecycle API and SDK operations, shared standalone config validation, and original-config launch support for installed definitions. Updates and rollback preserve pinned versions and refuse changes while active runs may use an agent.
- f8cfbe0: Sign-in hardening. A sign-in whose provider does not send `email_verified` is refused (`email_verification_unknown`) unless the connection opts in with the new `trustUnverifiedEmail` setting (default `false`, in the API and the identity file); an address marked unverified is always refused. Every call Krama makes to an identity provider (Discovery, JWKS, token, UserInfo) goes through an address guard that refuses private, loopback, link-local, multicast, reserved and cloud-metadata addresses in IPv4 and IPv6 (including IPv4 carried in IPv6), for literal addresses and for every address a name resolves to, and never follows a redirect; loopback is allowed only when the server itself runs on loopback. An issuer at such a literal address is refused when a connection is saved.
- 9b598bb: Add the official source: one repository and one pinned commit (by default `kramahq/krama-packs` at the commit the
  release was built against) that the reviewed agents and the built-in packs both come from. An operator can point it at
  a fork or turn it off with `officialSource` in `policy.json`, `KRAMA_OFFICIAL_SOURCE` and `KRAMA_OFFICIAL_SOURCE_SHA`,
  or `--official-source` and `--official-source-sha`. The pin must be a full commit.

  Every pack in that repository at the pin is in the Packs catalogue as `available`, marked by the new optional
  `Pack.official` (`{ url, sha }`), and installs through the usual preview, consent and digest-pinned install. An official
  pack installed at another commit shows `update_available`; moving to the pin is the usual update with its diff. The git
  home and Studio remotes refuse the official source as a place to write, and Krama never pushes to it.

- ecf2221: Sign-in with an organisation's own identity provider (ADR-0038) and the six roles per organisation (ADR-0014). `orgRole` is the ladder `viewer`, `requester`, `approver`, `author`, `operator`, `admin`, and memberships hold it; the server ranks route requirements against the contract's ladder. The server is an OpenID Connect relying party for any standard provider by configuration (Discovery, authorization code with PKCE, `state`, `nonce`, the `iss` response parameter, ID tokens checked against the provider's JWKS, one exact redirect URI, RP-initiated logout), built on `openid-client` and `jose`. A browser gets only an `HttpOnly`, `Secure`, `SameSite=Lax` session cookie; tokens stay on the server, and requests that change something with the cookie need the session's CSRF token. Each organisation connects providers (issuer, client, `client_secret_basic` or `private_key_jwt`, scopes, allowed email domains, a default role for just-in-time membership, optional claim to role mapping) through the admin API or a self-hosted `identity.json`; people pick an organisation per request with `X-Krama-Org`. The engine has an `IdentityDirectory` port with a contract suite; the server keeps it in memory for now. The static local token works as before.
- 485e3c1: Quotas per organisation (ADR-0036). Each organisation has limits for active runs, runs per day, hosted sandbox minutes per month, stored bytes and connected runners; a local install and the built-in organisation are unlimited unless a limit is set, and a hosted deployment sets defaults with `quotas` in `policy.json` or `KRAMA_QUOTA_*`. A run over the concurrent limit is created in the new `queued` state and starts, oldest first, when a run ends or the limit is raised; a run over a hard limit is refused with the `quota_exceeded` problem code and a plain sentence. Usage is kept in counters (new `org_quotas` and `org_counters` tables under row-level security), so reading it scans nothing. `GET /orgs/{orgId}/usage` shows an organisation's administrators their numbers against their limits, `PUT /orgs/{orgId}/quotas` lets platform administrators (the local token, or people named in `platformAdmins` or `KRAMA_PLATFORM_ADMINS`) change them, uploads are refused over the storage limit, and the runner hub turns away a runner over its organisation's limit. The web app shows a queued run in plain words and has a Usage & limits page for administrators.
- 96f3213: Each organisation has its own secret store (M13.4c). Named secrets (API keys, cloud credentials, other values) are sealed with AES-256-GCM under a key derived for the organisation from the deployment key, bound to the organisation and the secret's name, and kept apart by forced row-level security. An organisation can instead keep values in HashiCorp Vault (KV v2, reached through the same egress guard as identity providers). The hub's secret broker reads this store for every organisation, so hosted agents get the organisation's own credentials; the built-in organisation still resolves from the environment first and may use the store too. Each use sets "last used" and is recorded on the control chain by name, never by value.

  New routes: list and read names (operators), add, replace, delete and check a secret and choose where secrets are kept (administrators). Values are write-only and never appear in an answer. The web app gains Settings, Credentials: a short list and one form to add a key for end users, with variable names, who set what and where values are kept behind Details for administrators.

- 44d5f87: Organisations. The contract has an `Organization` resource with `org_` ids and the built-in `org_local`; a principal belongs to organisations with roles in each, and `/me` reports the organisation the caller acts in and their memberships. In the engine, every port that holds tenant data hands out one organisation's view (`forOrg`), and the use cases of an engine act in one organisation. A local server holds `org_local`, and its static token is an admin there.
- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- 22de121: A People page under Manage, for administrators. It lists everyone who has signed in to the organisation with the role each holds, and an administrator changes a role from there: the dialog says what the person gains or loses before anything is changed, and the only administrator cannot be made something else. The ids, dates and what each role may do are behind "Details". New routes `GET /members` and `PATCH /members/{userId}` (administrators only) back it; the identity directory gains `members(orgId)`.
- b44bc05: New run: "Run on" offers Automatic (recommended), My laptop and Hosted for the whole run, each with a plain sentence; administrators can open "Choose per agent". Run details show where each agent runs and why, with every place that was considered for administrators. The capabilities say whether hosted agents are available (`features.placement.hosted`).
- 270dfdd: A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.
- 9769346: Runner API gaps the Machines pages found (#110). A machine can be renamed by its owner or an administrator (`PATCH /runners/{id}`, audited as `runner.renamed`; a revoked one keeps its name). An enrolment token nobody used can be revoked by an administrator (`POST /runner-enrolments/{id}/revoke`, state `revoked`, audited); a used one is refused with `409`, and a revoked token is never spent. `RunnerSummary.lastSeenAt` says when the service last heard from a machine: the record keeps it when its link goes quiet, so "Offline since" survives a server restart. For administrators a runner also shows `link` (state, session, when its runs stop waiting) and `runs` (the runs it holds agents of on this replica, with its lease on each). The web app has Rename on a machine, Revoke on an unused token, and these details under "Details". The mock serves both operations, and `POST /__mock/runners` takes any runner field to show a state.
- c9728c7: Krama is now the OAuth authorization server for its runners (ADR-0038), built on `oidc-provider`: RFC 8414 metadata and a JWKS with rotating signing keys (encrypted at rest under the identity key), authorization code with PKCE (S256 only) and loopback redirects (RFC 8252), the device grant (RFC 8628), `client_credentials` with `private_key_jwt`, revocation, and registration of a runner's own key (RFC 7591) only with an approved attach or a one-time enrolment token. Access tokens are 15-minute JWTs (RFC 9068) for the runner connect endpoint, bound to the runner's key with DPoP (RFC 9449; proofs checked for method, address, age, replay and token hash). `RunnerAuth.verifyRunnerAccess(request)` is what the connect endpoint calls. An approval page asks the signed-in person "Attach this computer to this organisation?" (role `operator` or higher by default, set per organisation). Runners are principals of an organisation, owned by the person who attached them, stored under row-level security (migration 0007); the API lists them (`/runners`: administrators see all, anyone else their own), revokes them (the live link is closed through `RunnerHub.revoke`) and manages the organisation's runner settings and single-use, hour-long enrolment tokens (off by default). Attach, enrolment, token failures, key rotation and revocation are on the organisation's audit chain.
- 275884c: A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

  The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.

- 68bcd4c: A schedule can say where its runs go (`target`: a person's machine, or a hosted sandbox) and what to do when that machine is offline or does not accept scheduled runs (`offline`): `wait` up to a deadline (four hours by default), `skip` the fire, or fall back to `hosted` when the organisation allows it and no agent would need a subscription login. A held fire shows on the schedule (`waiting`) and starts, once, when the machine is back. The owner is told through the notifier when a fire is held or skipped, when an unattended run ends, and when an agent of an unattended run needs approval nobody can give.
- 1dec7e7: Runners show their version and update state, and the machine's backends with the provider command line tool they found; the Runners page warns when a tool is too old for a pack. Organisation administrators choose how runners update (automatic, with approval, or pinned) and the release channel; platform administrators set the minimum and recommended versions and the staged-rollout percentage, and can stop it (`/runner-rollout`).
- 0ecb857: Tool catalogue follow-ups (#145). `POST /tools/{id}/render` takes an optional `os`: for an agent on Windows, a tool started through a command shim (`npx`, `npm`, `pnpm`, `yarn`) is written as `cmd /c npx ...` in every backend's shape; the tool page has a "Windows machine" choice for it. The mock API serves the tool routes with sample tools, so the Tools pages work under `pnpm dev:ui`. On a touch screen the shared back link and the options of a segmented control are 44 px tall.
- 2a40006: Add the tool catalogue: one place where an organisation describes the tools (MCP servers) its agents may be given.
  A tool is described once and Krama writes the entry each backend reads. Nothing is allowed by being listed: an
  administrator allows a tool, which pins its description, hosts and secrets, and a newer description is not used until it
  is allowed again. New routes under `/tools`, the Studio change `useTool`, and the table `tool_catalogue`.
- c4f0b0e: Add triggers. A schedule starts a run of a pack from a cron expression, an interval, a single time or a signed webhook. Schedules can be paused, resumed, fired now and previewed, keep a history of their fires, skip or allow overlapping runs, and either catch up with one run or drop the fires missed while the server was down. A run can sleep until a time and is woken by a timer (new run status `waiting`, events `run.waiting` and `run.woken`). Decisions expire through the same timer queue. Orchestrators get the tools `sleep_until`, `schedule_create`, `schedule_list` and `schedule_cancel`; a schedule made by an agent stays `proposed` until a person confirms it.

  Webhooks are protected against replay: the signature covers a timestamp (`x-krama-timestamp`, accepted within five minutes) and each delivery id is remembered for 24 hours. **Breaking:** `x-krama-signature` is now `sha256=HMAC(secret, timestamp + "." + body)`; a signature over the body alone is refused. GitHub-style `x-hub-signature-256` is accepted with `x-github-delivery`.

- b73ec05: A run whose agent waits for its owner to approve it on the runner's machine says so. The hub's runtime tells the run (`onConsent`, `runConsentOf`), waits for the runner's `consent.updated` and starts the agent when the person approves, or fails with a plain sentence if they decline or nobody answers. A spawn for a run nobody started at the machine is marked `unattended`. `Run.consent` carries the short code, the agent's name and, for administrators, the digest, source and what it asks for; the run page shows "Waiting for your approval on <machine>: run `krama runner approve 7KQ-2PD`".

### Patch Changes

- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- bad7964: Fix `generate:check`: it now formats the generated text with Prettier before comparing, so it passes on a current tree and fails only when the contract changed without a regeneration. A test runs it, so CI catches a stale SDK.
- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [b44bc05]
- Updated dependencies [b642bfe]
- Updated dependencies [270dfdd]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [cc5a6a9]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
  - @kramahq/contract@0.4.0

## 0.1.2

### Patch Changes

- 720b872: `GET /audit` now serves the hash-chained control record: who did what, newest first, filtered by actor, action (and the actions under it) and a time range, with a cursor that pages backwards. Entries carry their chain position and hash. The ledger's `read` gained `order`, `beforeSeq`, `actor` and `kind`.
- 25ea47f: Record who did what on the hash-chained control record. Every audited command (run created, changed, paused, stopped, decision resolved, plan set) now writes a control record naming the principal, with their highest role (`ActorRef.role`, new and optional), in the same database transaction as the change: if the change rolls back so does the record, and subscribers hear of it only after the commit. A command whose record cannot be written does not happen.
- 1a4d17f: Run a pack with no methodology. `methodology` and `roster` are now optional (deprecated). A run of such a pack has one implicit phase until the orchestrator declares phases with the new `set_plan` tool (it may revise phases that have not started). Loop-backs are capped by platform policy, and in review mode the engine raises one final approval before the run can complete. A graph pack now also runs with relay (`krama`) delegation: the orchestrator delegates to its direct agents by name.
- 5591c50: The pack routes work: `POST /packs/preview` and `POST /packs/{id}/update/preview` are operations; `POST /packs` installs against a previewed digest (idempotent); update, rollback, enable, disable and uninstall; versions, the installed manifest and a read-only browser of an installed pack's files that cannot leave the pack. A source that is not allowed, a pack that does not validate and a pack that needs a newer Krama each have their own problem. An update preview may name a ref. Also: a route that lets "the owner" through (such as reading an operation you started) no longer demands an administrator.
- 4bf5632: Add the transcript routes: `GET /runs/{id}/transcript` (a run's lossless record, paged and filtered), `GET /runs/{id}/transcript/blobs/{sha256}` and `GET /runs/{id}/transcript/verify`. They need the `operator` role. The event stream also serves the topic `run:<id>:transcript`, resumable with `Last-Event-ID`.
- Updated dependencies [720b872]
- Updated dependencies [25ea47f]
- Updated dependencies [1a4d17f]
- Updated dependencies [5591c50]
- Updated dependencies [4bf5632]
  - @kramahq/contract@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [55fa219]
  - @kramahq/contract@0.2.0

## 0.1.0

### Minor Changes

- 2f2ab26: A typed client for the Krama API, built on the contract's types: capabilities, projects, packs, runs (including their activity), and decisions. Errors are `ApiError` (the problem code and trace id are kept; an unreachable server is status 0). The live event stream stays open and resumes from the last event it delivered after a drop, reports `connecting`, `live`, `reconnecting` and `disconnected`, and asks for a fresh snapshot when the server no longer has events back to its position (410). This is a hand-written client for now; the generated one lands with M5.4.
- a42894c: Add a client generated from the contract route table: `client.api.<operationId>(...)` for every operation (typed path parameters, query, body and response, an automatic `Idempotency-Key` on creates, `If-Match` where the route needs it) and `client.call(id, args)`. A `@kramahq/sdk/conformance` entry runs the same checks against the mock and the server.
