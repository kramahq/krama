---
'kramahq': minor
'@kramahq/runner-cli': minor
'@kramahq/contract': minor
'@kramahq/sdk': minor
---

A first run no longer needs anything installed by hand. Krama fetches the tool that connects it to each coding agent (Claude, Codex, GitHub Copilot, OpenCode, Antigravity) the first time an agent needs it, at the version it was tested with, into `~/.krama/wrappers`; before, a run stopped with `spawn a2a-claude ENOENT`. A connected machine is given work before the tool is there and does the same. An agent that would use a login nobody made is stopped with the way to sign in. Set `KRAMA_WRAPPERS=path` to use the ones on your PATH.

A new System health page shows which agents each machine can run, what was looked at and what to do about what is missing, and New run says so before a run that would stop. The same is in the API: `GET /system-health` and `POST /system-health/check`.
