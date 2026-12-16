---
'@kramahq/server': minor
---

`--provisioner kubernetes` (with `--runner-image`, `--runner-control-url`, `--kubeconfig`, `--k8s-mode` and the `KRAMA_K8S_*` variables) places hosted runs on Kubernetes through `@kramahq/provisioner-kubernetes`, one namespace per organisation sized by its `concurrentRuns` quota.
