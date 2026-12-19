# @kramahq/store

## 0.3.0

### Minor Changes

- 86756d9: Audit records can leave the instance and still be checked (#60). When a run ends its transcript is sealed: the position and hash it ended at go on the control chain (`transcript.sealed`), and `GET /runs/{id}/transcript/verify` checks the seal, so a transcript cut short at the end fails with `seal_mismatch` even when its stored head was moved back too. `GET /runs/{id}/transcript/export` and `GET /audit/export?from&to` give a gzipped bundle (`manifest.json`, the records in order as NDJSON, `blobs/<sha256>`). `POST /audit/verify` checks a bundle against itself and against this server; `krama audit verify <file>` checks one offline and names the record where it breaks.
- 656092b: Autoscaling of the sandbox pool. A pool controller sizes each organisation's warm pool from its recent sandbox starts, the runs waiting and its concurrent-runs quota (held to a cap per organisation and one for the platform), grows at once and shrinks to nothing only after demand stayed low. It runs on one replica at a time (a named leader lease on the database) and each round is idempotent. Sandbox pods carry the organisation's class resources, a priority class (the pods of a warm pool give way first), tolerations and a node selector for a dedicated sandbox node pool, and annotations the cluster autoscaler and Karpenter read, so nodes scale without Krama owning them; a run takes a sandbox of its own when a pool has nothing warm yet. Metrics at `GET /metrics` (`KRAMA_METRICS=1`, a bearer token beyond loopback): queue length, warm, active and pending sandboxes per organisation, and the time to a sandbox.

  The dense tier, optional and off by default: an organisation's administrator can choose to have its runs share one long-lived sandbox of its own (or a small fixed set) where the platform offers it, as separate processes and workspaces. It never holds another organisation's run, stays inside the organisation's namespace and network policy, has a limit of runs a pod, and falls back to a sandbox per run when full. A run in a dense sandbox is given back by stopping its agents and cleaning its workspace, not by deleting the pod. Hosted runs now ask for their sandbox in their own organisation.

  New operations `getOrgSandboxes` and `setOrgSandboxes`.

- 65ecec1: The identity key is checked at start, and can be rotated (issue #90). The database records the fingerprint of the key
  its secrets are sealed with; a server holding another key (a replica that made its own `identity.key`, say) is refused
  with what to do instead of starting and failing to read the others' secrets. Starting with the new key in
  `KRAMA_IDENTITY_KEY` and the old one in `KRAMA_IDENTITY_KEY_PREVIOUS` seals every value again with the new key in one
  transaction: provider credentials, sessions' ID tokens, sign-in attempts, the authorization server's artifacts and
  signing keys, and each organisation's secrets and Vault token. `SecretBox` opens with previous keys; migration 0012
  adds the rotation's row-level security exception. See docs/identity-key.md.
- f8cfbe0: Identity lives in the database. People, organisation memberships, provider connections, sign-in sessions and sign-in attempts are stored by the store (migration `0005_identity`), so a restart keeps everyone signed in and several server replicas can share one database: a sign-in begun on one replica is finished on another, and signing out on one ends the session on all. The engine gains `SessionStorage` and `SignInAttemptStorage` ports with contract suites; the store adds `PgIdentityDirectory`, `PgSessionStorage` and `PgSignInAttemptStorage`, which the server uses by default, with `identity.json` synchronised in at start as a seed for self-hosted installs.

  Every identity table is under forced row-level security. Connections, their email domains and memberships follow the organisation of the transaction like every tenant table; the lookups sign-in makes before it knows an organisation (connections by email domain, a person by issuer and subject, a session by the digest of its cookie) are narrow exceptions, each opened by a setting that names exactly what is looked up, and tested not to show another organisation's data. Provider credentials, ID tokens and sign-in attempts are stored encrypted with AES-256-GCM, bound to their row (`KRAMA_IDENTITY_KEY`, else a key made under the server's home; replicas must share it); credentials from the identity file are stored only as a reference to their environment variable or key file. Sessions and attempts are stored under the digest of their cookie value, the CSRF token is derived from the cookie rather than stored, and ended sessions and expired attempts are removed as they are found and every ten minutes.

- 485e3c1: Quotas per organisation (ADR-0036). Each organisation has limits for active runs, runs per day, hosted sandbox minutes per month, stored bytes and connected runners; a local install and the built-in organisation are unlimited unless a limit is set, and a hosted deployment sets defaults with `quotas` in `policy.json` or `KRAMA_QUOTA_*`. A run over the concurrent limit is created in the new `queued` state and starts, oldest first, when a run ends or the limit is raised; a run over a hard limit is refused with the `quota_exceeded` problem code and a plain sentence. Usage is kept in counters (new `org_quotas` and `org_counters` tables under row-level security), so reading it scans nothing. `GET /orgs/{orgId}/usage` shows an organisation's administrators their numbers against their limits, `PUT /orgs/{orgId}/quotas` lets platform administrators (the local token, or people named in `platformAdmins` or `KRAMA_PLATFORM_ADMINS`) change them, uploads are refused over the storage limit, and the runner hub turns away a runner over its organisation's limit. The web app shows a queued run in plain words and has a Usage & limits page for administrators.
- 96f3213: Each organisation has its own secret store (M13.4c). Named secrets (API keys, cloud credentials, other values) are sealed with AES-256-GCM under a key derived for the organisation from the deployment key, bound to the organisation and the secret's name, and kept apart by forced row-level security. An organisation can instead keep values in HashiCorp Vault (KV v2, reached through the same egress guard as identity providers). The hub's secret broker reads this store for every organisation, so hosted agents get the organisation's own credentials; the built-in organisation still resolves from the environment first and may use the store too. Each use sets "last used" and is recorded on the control chain by name, never by value.

  New routes: list and read names (operators), add, replace, delete and check a secret and choose where secrets are kept (administrators). Values are write-only and never appear in an answer. The web app gains Settings, Credentials: a short list and one form to add a key for end users, with variable names, who set what and where values are kept behind Details for administrators.

- 844def6: Organisations in the database. Every tenant-owned table has an `org_id`; migration `0004_organizations` adds an `organizations` table, moves everything a database already holds into the built-in `org_local`, and puts row-level security on every tenant table (`FORCE ROW LEVEL SECURITY`, a policy keyed on the transaction's `app.org_id`), so a query without an organisation sees nothing. The store, event log, memory and audit ledger are roots whose `forOrg` hands out one organisation's view; each runs its statements in a transaction that sets the organisation, and drops to the plain role `krama_app` first when the connection is a superuser (as PGlite's is). Hosted operators should connect as a plain role that owns the tables. The timer loop claims due jobs of every organisation in one fair statement (`TenantStore.allOrgJobs`). Audit chains are now per organisation.
- 22de121: A People page under Manage, for administrators. It lists everyone who has signed in to the organisation with the role each holds, and an administrator changes a role from there: the dialog says what the person gains or loses before anything is changed, and the only administrator cannot be made something else. The ids, dates and what each role may do are behind "Details". New routes `GET /members` and `PATCH /members/{userId}` (administrators only) back it; the identity directory gains `members(orgId)`.
- 9769346: Runner API gaps the Machines pages found (#110). A machine can be renamed by its owner or an administrator (`PATCH /runners/{id}`, audited as `runner.renamed`; a revoked one keeps its name). An enrolment token nobody used can be revoked by an administrator (`POST /runner-enrolments/{id}/revoke`, state `revoked`, audited); a used one is refused with `409`, and a revoked token is never spent. `RunnerSummary.lastSeenAt` says when the service last heard from a machine: the record keeps it when its link goes quiet, so "Offline since" survives a server restart. For administrators a runner also shows `link` (state, session, when its runs stop waiting) and `runs` (the runs it holds agents of on this replica, with its lease on each). The web app has Rename on a machine, Revoke on an unused token, and these details under "Details". The mock serves both operations, and `POST /__mock/runners` takes any runner field to show a state.
- c9728c7: Migration 0007: `runner_records`, `runner_enrolments` and `runner_settings` (tenant tables) and `oauth_artifacts` and `oauth_signing_keys` (the authorization server's own storage, sealed), all under forced row-level security with narrow named lookups.
- 3606ebe: A request made with a session cookie reads its session, the person and their memberships in one database transaction
  instead of three: 5 round trips instead of 12 on Postgres (issue #91). `SessionStorage` gains an optional
  `useWithPerson`, which the database storage implements; memberships are still read on every request, so a revoked role
  counts at once. A test counts the round trips of the hot paths (docs/database-round-trips.md).
- 5788999: Several control-plane replicas on one Postgres database. A run is driven by one replica at a time (a lease row with an expiry and a fencing token); a replica that dies or shuts down hands its runs to the others, which recover them as after a crash. Runners may connect to any replica: the others see them, send them control requests and A2A streams, hear their events, and serve an agent's call for a run they drive; revoking a runner ends its link everywhere. Event streams on any replica see events appended by any other. Replicas talk through a small `ReplicaBus` port, on Postgres `LISTEN/NOTIFY` first (the embedded database's own notifications in tests). Start with `--replicas` (`KRAMA_REPLICAS=1`) and a database URL; a local install is unchanged. The server answers `/healthz` and `/readyz`, and the Helm chart takes `replicaCount` above 1 with probes, a rolling update and a PodDisruptionBudget.
- 2a40006: Add the tool catalogue: one place where an organisation describes the tools (MCP servers) its agents may be given.
  A tool is described once and Krama writes the entry each backend reads. Nothing is allowed by being listed: an
  administrator allows a tool, which pins its description, hosts and secrets, and a newer description is not used until it
  is allowed again. New routes under `/tools`, the Studio change `useTool`, and the table `tool_catalogue`.
- c4f0b0e: Add triggers. A schedule starts a run of a pack from a cron expression, an interval, a single time or a signed webhook. Schedules can be paused, resumed, fired now and previewed, keep a history of their fires, skip or allow overlapping runs, and either catch up with one run or drop the fires missed while the server was down. A run can sleep until a time and is woken by a timer (new run status `waiting`, events `run.waiting` and `run.woken`). Decisions expire through the same timer queue. Orchestrators get the tools `sleep_until`, `schedule_create`, `schedule_list` and `schedule_cancel`; a schedule made by an agent stays `proposed` until a person confirms it.

  Webhooks are protected against replay: the signature covers a timestamp (`x-krama-timestamp`, accepted within five minutes) and each delivery id is remembered for 24 hours. **Breaking:** `x-krama-signature` is now `sha256=HMAC(secret, timestamp + "." + body)`; a signature over the body alone is refused. GitHub-style `x-hub-signature-256` is accepted with `x-github-delivery`.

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

- 720b872: `GET /audit` now serves the hash-chained control record: who did what, newest first, filtered by actor, action (and the actions under it) and a time range, with a cursor that pages backwards. Entries carry their chain position and hash. The ledger's `read` gained `order`, `beforeSeq`, `actor` and `kind`.
- 25ea47f: Record who did what on the hash-chained control record. Every audited command (run created, changed, paused, stopped, decision resolved, plan set) now writes a control record naming the principal, with their highest role (`ActorRef.role`, new and optional), in the same database transaction as the change: if the change rolls back so does the record, and subscribers hear of it only after the commit. A command whose record cannot be written does not happen.

### Patch Changes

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

- 5aa3c71: Add the persisted, cursor-ordered event log (`PgEventLog`) with topic filtering, replay by cursor, retention by count and age, and `CursorGoneError` for cursors older than retention.
- 195e3b8: Add the PGlite/Postgres store (Drizzle schema, embedded migrations, optimistic versions) and an artifact catalog to the `Store` port.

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
