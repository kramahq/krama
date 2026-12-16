---
'@kramahq/engine': minor
'@kramahq/server': minor
'@kramahq/runner-hub': minor
---

A schedule's target (its machine, or the hosted sandbox it fell back to) becomes the placement request of the run it starts and is recorded in the run's placement. An agent whose runner was named (by a schedule or by the run) starts there or not at all; one placed automatically is placed again only while nothing of the run has started. A refusal caused only by an offline runner reports `runnerOffline`, and a run started by a schedule, webhook or event is then created unplaced instead of refused.
