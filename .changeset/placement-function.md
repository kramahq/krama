---
'@kramahq/contract': minor
'@kramahq/engine': minor
---

Placement is decided per agent. `CreateRun` takes `placement` (the whole run, the orchestrator, or per agent id; each target is `auto`, `hosted`, `{ runner }` or `{ labels }`), a pack may state its own default, and a run records where each agent runs and why. The engine gains a pure `decidePlacement` that refuses hosted subscription logins, runners of other people, runners without the backend installed or signed in, and disconnected runners, prefers the owner's machine for subscription agents and hosted for organisation credentials, and keeps agents that call each other on one runner (or refuses the run, naming them).
