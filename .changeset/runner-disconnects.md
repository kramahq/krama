---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/gateway': minor
'@kramahq/runner-hub': minor
'@kramahq/runner-link': minor
'@kramahq/sdk': minor
'@kramahq/server': minor
'@kramahq/ui': minor
---

A runner that goes away is a normal state, not an error. The engine knows when a runner is connected, disconnected or reset; the steps of its agents show `waiting_on_runner` instead of failing and carry on when it is back (a task is followed or read, never sent again). Each organisation sets a grace period (15 minutes by default, 2 hours for a runner that takes unattended runs); past it the run is paused with the reason, the owner is notified, and a person resumes it once the runner is back. Lease renewals answer from where each run was placed and are released only when the run ends or moves.

The run page says it plainly ("Your laptop is offline", "Paused: your laptop was away for more than 15 minutes") and keeps the runner id, last seen, session and lease state and grace settings under the run's details.
