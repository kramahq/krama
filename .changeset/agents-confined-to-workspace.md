---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Agents write only inside their run workspace by default, on every backend, whatever their pack's config asks for: Claude
runs in `acceptEdits` without pre-approved shell or edit tools, Codex in its `workspace-write` sandbox with a temp directory
inside the run, and Copilot with its command sandbox switched on. OpenCode no longer has its permission requests approved
by the wrapper, and Antigravity keeps the SDK's default tool policy. The operator of a machine can switch this off with
`KRAMA_AGENT_CONFINEMENT=off`; a pack cannot. Codex agents also start in a run workspace that is not a Git repository.
