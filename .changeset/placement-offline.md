---
'@kramahq/engine': minor
---

A run that cannot be placed only because a runner is offline reports `runnerOffline` on the refusal. A schedule or webhook that passes `placementOutcome` to `RunService.create` gets the outcome and the run is still created, so the schedule's own offline policy can wait, skip or fall back; a person starting a run by hand is still refused with the reason.
