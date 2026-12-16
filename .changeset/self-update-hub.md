---
'@kramahq/runner-hub': minor
'@kramahq/runner-protocol': minor
---

The hub steers each runner of a user's machine to a version: it puts the policy in `welcome`, asks for an update with `update.available` (a version only), keeps what the runner reports, and gives a runner below the minimum, or one restarting to update, no work. `decideUpdate` picks the version from the organisation's policy (auto, approve, pinned; channel) and the deployment's staged rollout (percentage fixed per runner, stop); it never moves a runner to an older version. Version comparison (`compareVersions`) is shared by the control plane, the runner and the launcher.
