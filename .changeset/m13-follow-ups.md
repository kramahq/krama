---
'@kramahq/runner-hub': minor
'@kramahq/engine': minor
'@kramahq/mock': patch
---

M13 follow-ups (#124). Workspace browsing reaches every runner that holds part of a run: a run whose agents are on several runners lists the workspaces of each (those of another runner than the one it was placed on as `<runnerId>.<id>`), and a runner that is away leaves only its own out; the hub gains `placementsOf(runId)`. A hibernated run's snapshot now counts against the organisation's storage while it is kept, in the same transaction as the run's record; a snapshot is asked for no larger than what is left of the limit, and a run is not hibernated when the storage is full. The usage report says storage covers artifacts and snapshots.
