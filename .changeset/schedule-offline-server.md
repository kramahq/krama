---
'@kramahq/runner-hub': minor
'@kramahq/server': minor
---

A run that a schedule sent to a person's machine starts its agents there or not at all, never on another runner. The runner list says whether each machine accepts scheduled runs and whether it is kept awake. A runner's change of its unattended setting is seen at once by the schedules that target it, a hosted fallback is checked against the organisation's limits and the agents' credential modes, and organisation engines now see the runner registry (they did not before).
