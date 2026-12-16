---
'@kramahq/agent-runtime': minor
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/runner-protocol': minor
'@kramahq/runner-core': minor
'@kramahq/runner-hub': minor
'@kramahq/runner-cli': minor
'@kramahq/server': minor
'@kramahq/sdk': minor
'kramahq': minor
---

Each pack has a sandbox setting: `auto` (default), `on` or `off`, kept by Krama per organisation and changed by an
administrator on the pack page, with `krama sandbox <pack> off` or with `PUT /api/v1/packs/{id}/sandbox`. `auto` confines
agents to their run workspace on a person's machine, on the server itself and in a shared hosted sandbox, and not in a
hosted sandbox made for the run alone. With the sandbox off, agents can run git, gh and npm with the logins of the
machine they run on. A run keeps the setting it was created with and shows how its agents were started. A runner on a
person's machine runs agents unsandboxed only if its own `runner.yaml` says `allowUnsandboxed: true`.
