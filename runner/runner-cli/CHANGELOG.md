# @kramahq/runner-cli

## 0.1.0

### Minor Changes

- e06d9e5: Add the `krama runner` command line: `connect` (browser sign-in with PKCE, `--device`, or a one-time `--enroll` token, then three questions answered on the machine and written to the local policy, `runner.yaml`), `start`, `status`, `pending`, `approve` and `deny` (on the machine's own consent record), `logout` and `uninstall`. The device key is kept in the macOS Keychain, with Windows DPAPI or in the Linux Secret Service (a file only the user can read is the fallback), and the runner starts at login as the user: a LaunchAgent, a systemd user unit or a per-user `Run` entry, kept running by a small supervisor. The old development entry point stays behind `connect --dev`.

  The `krama` command forwards `krama runner ...` to it. Packaging: `pnpm -F @kramahq/runner-cli package` builds one executable per OS with a pinned Node (a Node single-executable application).

- 8387cff: Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
  administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
  agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
  hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
  machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
  person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
- 7bff8b8: Add `krama-runner connect --dev`, a development entry point that runs a runner on this machine connected to a server over a WebSocket with an admin token (set `KRAMA_TOKEN`). It follows `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and `NODE_EXTRA_CA_CERTS`, takes `--ca-file` and `--proxy`, can add backend descriptors and run a backend with a script (`--backend`, `--run`), and says in plain words why a connection was refused. Not the real runner command: attaching by signing in, a device key and a local policy come with M13.3b to M13.3e.
- a215e49: Follow-ups to the rescue channel (#146). The web app shows a machine whose WebSocket is blocked as "Reaching Krama through the fallback", with the server's hint for anyone and the reason, attempts and times for administrators, instead of plain "offline". `krama runner status` says when the runner reaches Krama through the fallback and why (`--verbose` adds the detail). The container runner (hosted sandboxes) and the development runner offer the `rescue` feature too, polling with the same credential as their connection. With several server replicas, each tells the others which runners poll its rescue desk, so any replica lists them, and a replica that wants a runner whose poll another replica holds asks that replica to nudge it.
- cc5a6a9: A runner whose WebSocket is blocked can say so (feature `rescue`). After three failed attempts it polls `POST /api/v1/runners/rescue` over HTTPS, authenticated like the connection request and through the same proxy, saying why the WebSocket fails (`ws_refused`, `ws_timeout`, `ws_closed`, `tls_failed`, `proxy_error`, `unknown`). The hub holds the poll for up to 50 seconds and answers one directive: `retry`, `retry_at` (another address of the same service, used only if the runner accepts its origin), `wait`, `update` (a version, through the runner's own update flow), `stop` or `none`. The poll carries no frame, no address and no credential in its body. While a runner polls, the runner list shows it as reaching Krama through the fallback (`fallback` on a runner, with the reason and a hint for a person), and the hub tells it to connect at once when it has work for it. Runners and servers without the feature are unaffected.
- 84aec31: The runner updates itself, driven by the server and verified by the runner. A small launcher (the installed `krama`) starts the current version from `runner/versions/<v>/`, switches to a newer one the runner unpacked, and goes back to the previous version when the new one does not connect and pass its health check within two minutes. The runner builds the release address itself from a fixed host, checks the minisign signature of the release manifest against a key built into the program and the SHA-256 of the file, never goes to an older version, stops taking new runs, lets active runs finish within ten minutes and restarts. `scripts/release-sign.mjs` signs and publishes a release in the pipeline (the key comes from the environment). The install scripts check the signature of `SHA256SUMS`. Wrappers pinned by a backend descriptor are installed by the runner into its own folder on first use with the user's npm, and the provider CLI versions are reported.

### Patch Changes

- a60adc9: The server records the workspace changes a runner uploads after each agent turn: bodies by hash in the audit blob store of the runner's organisation, and each turn as a `workspace.changes` record in the run's transcript, tied to the step that sent the message. The runs API reads them back (`/runs/{id}/changes`). The attach approval page and the runner's connect command say what is uploaded (transcript, tool calls, usage, workspace changes up to the size limit) and what never is (secret values, CLI logins, files outside the workspace) from one text in the protocol package.
- Updated dependencies [c4f0b0e]
- Updated dependencies [cdc22b8]
- Updated dependencies [c260312]
- Updated dependencies [c4f0b0e]
- Updated dependencies [7c4940c]
- Updated dependencies [8e93198]
- Updated dependencies [bad7964]
- Updated dependencies [71e53d2]
- Updated dependencies [5c03fba]
- Updated dependencies [777e088]
- Updated dependencies [4fc4a54]
- Updated dependencies [8387cff]
- Updated dependencies [14246f0]
- Updated dependencies [ed88cf6]
- Updated dependencies [275884c]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [c260312]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [cc5a6a9]
- Updated dependencies [3037835]
- Updated dependencies [f4ed4cf]
- Updated dependencies [f201b6b]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [84aec31]
- Updated dependencies [091d128]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/agent-runtime@0.4.0
  - @kramahq/runner-core@0.1.0
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
  - @kramahq/runner-identity@0.1.0
  - @kramahq/runner-ws@0.1.0
