---
'@kramahq/runner-cli': minor
'kramahq': minor
---

Add the `krama runner` command line: `connect` (browser sign-in with PKCE, `--device`, or a one-time `--enroll` token, then three questions answered on the machine and written to the local policy, `runner.yaml`), `start`, `status`, `pending`, `approve` and `deny` (on the machine's own consent record), `logout` and `uninstall`. The device key is kept in the macOS Keychain, with Windows DPAPI or in the Linux Secret Service (a file only the user can read is the fallback), and the runner starts at login as the user: a LaunchAgent, a systemd user unit or a per-user `Run` entry, kept running by a small supervisor. The old development entry point stays behind `connect --dev`.

The `krama` command forwards `krama runner ...` to it. Packaging: `pnpm -F @kramahq/runner-cli package` builds one executable per OS with a pinned Node (a Node single-executable application).
