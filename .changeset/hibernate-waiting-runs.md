---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/runner-protocol': minor
'@kramahq/runner-core': minor
'@kramahq/runner-hub': minor
'@kramahq/agent-runtime': minor
'@kramahq/artifacts-fs': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/sdk': patch
'@kramahq/server': minor
---

Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

- `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
- The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
- A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
- The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
- The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.
