---
'@kramahq/runner-core': minor
'@kramahq/runner-hub': minor
---

Runs have leases on the runner. `LinkedRunner` keeps the lease each spawn grants and renews it with `lease.renew` every third of its time (and at once after a reconnect). A lease that could not be renewed in time has lapsed: the run is fenced and new A2A streams for it are refused with `lease_lapsed` until the control plane answers `held`; `released` stops the run's agents. The hub forgets stopped agents after a grace period (`RemoteAgentRuntime.sweep`), keeping where a run was so its workspaces can still be read.
