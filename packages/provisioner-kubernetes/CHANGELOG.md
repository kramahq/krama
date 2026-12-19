# @kramahq/provisioner-kubernetes

## 0.1.0

### Minor Changes

- 656092b: Autoscaling of the sandbox pool. A pool controller sizes each organisation's warm pool from its recent sandbox starts, the runs waiting and its concurrent-runs quota (held to a cap per organisation and one for the platform), grows at once and shrinks to nothing only after demand stayed low. It runs on one replica at a time (a named leader lease on the database) and each round is idempotent. Sandbox pods carry the organisation's class resources, a priority class (the pods of a warm pool give way first), tolerations and a node selector for a dedicated sandbox node pool, and annotations the cluster autoscaler and Karpenter read, so nodes scale without Krama owning them; a run takes a sandbox of its own when a pool has nothing warm yet. Metrics at `GET /metrics` (`KRAMA_METRICS=1`, a bearer token beyond loopback): queue length, warm, active and pending sandboxes per organisation, and the time to a sandbox.

  The dense tier, optional and off by default: an organisation's administrator can choose to have its runs share one long-lived sandbox of its own (or a small fixed set) where the platform offers it, as separate processes and workspaces. It never holds another organisation's run, stays inside the organisation's namespace and network policy, has a limit of runs a pod, and falls back to a sandbox per run when full. A run in a dense sandbox is given back by stopping its agents and cleaning its workspace, not by deleting the pod. Hosted runs now ask for their sandbox in their own organisation.

  New operations `getOrgSandboxes` and `setOrgSandboxes`.

- 14ca32c: The Kubernetes adapter of `RunnerProvisioner`: one sandbox per run in a namespace per organisation, in `pod` mode (a plain Pod) or `agent-sandbox` mode (a Sandbox of the Kubernetes SIG Apps project, or a claim on the organisation's own warm pool). Each namespace gets a ResourceQuota, a LimitRange, a default-deny NetworkPolicy with DNS, control-plane and configured egress allowed (the cloud metadata address always blocked), and the restricted Pod Security level. The join token travels in a Secret the pod mounts as a file (or through the exec stream for a warm sandbox), never in a label, an annotation or a log; sandboxes are non-root, read-only, drop all capabilities, have no service-account token, and use a gVisor runtime class by default. Orphans are removed by owner label.

### Patch Changes

- fe35ec6: With several replicas, a server no longer removes a sandbox just because it does not hold it. A sandbox (and a place in a dense pod) is an orphan only by shared state: its run ended or is gone, or a run that should be driven has had no live lease for a long while. One replica at a time reaps (a lease on the database), a new replica leaves what others drive alone, and nothing is removed if the shared state cannot be read. A single server behaves as before.
- Updated dependencies [deeaf88]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [117e152]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [d26503f]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [ae06553]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
  - @kramahq/engine@0.5.0
