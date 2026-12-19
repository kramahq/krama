# kramahq

## 0.1.0

### Minor Changes

- 86756d9: Audit records can leave the instance and still be checked (#60). When a run ends its transcript is sealed: the position and hash it ended at go on the control chain (`transcript.sealed`), and `GET /runs/{id}/transcript/verify` checks the seal, so a transcript cut short at the end fails with `seal_mismatch` even when its stored head was moved back too. `GET /runs/{id}/transcript/export` and `GET /audit/export?from&to` give a gzipped bundle (`manifest.json`, the records in order as NDJSON, `blobs/<sha256>`). `POST /audit/verify` checks a bundle against itself and against this server; `krama audit verify <file>` checks one offline and names the record where it breaks.
- c4f0b0e: Add the command line: `krama serve` starts the server (`--pack` loads a pack folder, `--database-url` uses Postgres, `--recovery` chooses what happens to interrupted runs), and `status`, `packs`, `run`, `runs`, `runs show`, `stop`, `pause`, `resume`, `inbox`, `decide` and `pack validate` work against a running server. The package installs both `krama` and `kramahq`. The server package is now published so that the command line can install it.
- e06d9e5: Add the `krama runner` command line: `connect` (browser sign-in with PKCE, `--device`, or a one-time `--enroll` token, then three questions answered on the machine and written to the local policy, `runner.yaml`), `start`, `status`, `pending`, `approve` and `deny` (on the machine's own consent record), `logout` and `uninstall`. The device key is kept in the macOS Keychain, with Windows DPAPI or in the Linux Secret Service (a file only the user can read is the fallback), and the runner starts at login as the user: a LaunchAgent, a systemd user unit or a per-user `Run` entry, kept running by a small supervisor. The old development entry point stays behind `connect --dev`.

  The `krama` command forwards `krama runner ...` to it. Packaging: `pnpm -F @kramahq/runner-cli package` builds one executable per OS with a pinned Node (a Node single-executable application).

- 411286f: Node 24 or later is required. The container images are built on Node 24, and the checks run on Node 24 only.
- ecf2221: Sign-in with an organisation's own identity provider (ADR-0038) and the six roles per organisation (ADR-0014). `orgRole` is the ladder `viewer`, `requester`, `approver`, `author`, `operator`, `admin`, and memberships hold it; the server ranks route requirements against the contract's ladder. The server is an OpenID Connect relying party for any standard provider by configuration (Discovery, authorization code with PKCE, `state`, `nonce`, the `iss` response parameter, ID tokens checked against the provider's JWKS, one exact redirect URI, RP-initiated logout), built on `openid-client` and `jose`. A browser gets only an `HttpOnly`, `Secure`, `SameSite=Lax` session cookie; tokens stay on the server, and requests that change something with the cookie need the session's CSRF token. Each organisation connects providers (issuer, client, `client_secret_basic` or `private_key_jwt`, scopes, allowed email domains, a default role for just-in-time membership, optional claim to role mapping) through the admin API or a self-hosted `identity.json`; people pick an organisation per request with `X-Krama-Org`. The engine has an `IdentityDirectory` port with a contract suite; the server keeps it in memory for now. The static local token works as before.
- 485e3c1: Quotas per organisation (ADR-0036). Each organisation has limits for active runs, runs per day, hosted sandbox minutes per month, stored bytes and connected runners; a local install and the built-in organisation are unlimited unless a limit is set, and a hosted deployment sets defaults with `quotas` in `policy.json` or `KRAMA_QUOTA_*`. A run over the concurrent limit is created in the new `queued` state and starts, oldest first, when a run ends or the limit is raised; a run over a hard limit is refused with the `quota_exceeded` problem code and a plain sentence. Usage is kept in counters (new `org_quotas` and `org_counters` tables under row-level security), so reading it scans nothing. `GET /orgs/{orgId}/usage` shows an organisation's administrators their numbers against their limits, `PUT /orgs/{orgId}/quotas` lets platform administrators (the local token, or people named in `platformAdmins` or `KRAMA_PLATFORM_ADMINS`) change them, uploads are refused over the storage limit, and the runner hub turns away a runner over its organisation's limit. The web app shows a queued run in plain words and has a Usage & limits page for administrators.
- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- 270dfdd: A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.
- 2703782: Serve the web app from the server. `krama serve` serves the built app at its own address and prints a sign-in link (`--ui-dir`, `--no-ui`, `--print-link`). The web app gains a sign-in page, a schedules screen, and a Live view of a run that shows the team at work, lets you answer on the spot and replays the run.

### Patch Changes

- 091d128: Split `@kramahq/agents` in two (ADR-0037). `@kramahq/gateway` holds the A2A gateway the server uses to talk to agents: codec, egress policy, card trust, auth and interactions. `@kramahq/agent-runtime` holds what starts and supervises wrapper agents on one machine: the process manager, port allocator, process ledger and orphan reaping, process-tree stop, workspaces, direct launch on Windows, the config builder, backend descriptors and their registry, `krama doctor` checks and the backend scaffold. The agent runtime imports nothing of the control plane, so every runner can use it; it has its own types for agents, spawn requests and backend descriptors, and the server adapts it to the engine's `AgentRuntime` port. Behaviour does not change. `@kramahq/agents` is no longer published; import from the two new packages instead.
- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [bad7964]
- Updated dependencies [c4f0b0e]
- Updated dependencies [cdc22b8]
- Updated dependencies [c260312]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [c4f0b0e]
- Updated dependencies [981a26e]
- Updated dependencies [c4f0b0e]
- Updated dependencies [7c4940c]
- Updated dependencies [8e93198]
- Updated dependencies [bad7964]
- Updated dependencies [117e152]
- Updated dependencies [8436ec9]
- Updated dependencies [656092b]
- Updated dependencies [76335ae]
- Updated dependencies [d3ab622]
- Updated dependencies [b7d6592]
- Updated dependencies [af763b5]
- Updated dependencies [71e53d2]
- Updated dependencies [0b45558]
- Updated dependencies [270739b]
- Updated dependencies [f8cfbe0]
- Updated dependencies [65ecec1]
- Updated dependencies [f8cfbe0]
- Updated dependencies [3af2ec6]
- Updated dependencies [e06d9e5]
- Updated dependencies [411286f]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [d26503f]
- Updated dependencies [b44bc05]
- Updated dependencies [46614be]
- Updated dependencies [4b70ddc]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [14246f0]
- Updated dependencies [7bff8b8]
- Updated dependencies [a777494]
- Updated dependencies [ed88cf6]
- Updated dependencies [275884c]
- Updated dependencies [a215e49]
- Updated dependencies [43347c8]
- Updated dependencies [eccd8f5]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [fe35ec6]
- Updated dependencies [68bcd4c]
- Updated dependencies [82edb15]
- Updated dependencies [bad7964]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [44280d8]
- Updated dependencies [a60adc9]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [091d128]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [2703782]
- Updated dependencies [c260312]
  - @kramahq/sdk@0.2.0
  - @kramahq/git@0.2.0
  - @kramahq/server@0.2.0
  - @kramahq/agent-runtime@0.4.0
  - @kramahq/pack@0.2.0
  - @kramahq/runner-cli@0.1.0

## 0.0.1

### Patch Changes

- Updated dependencies [7e54834]
- Updated dependencies [56526e6]
- Updated dependencies [2883451]
- Updated dependencies [90f521c]
- Updated dependencies [99fbfb3]
- Updated dependencies [bc1d7e5]
- Updated dependencies [80a8b0d]
  - @kramahq/agents@0.3.1
  - @kramahq/git@0.1.0
  - @kramahq/pack@0.1.0
