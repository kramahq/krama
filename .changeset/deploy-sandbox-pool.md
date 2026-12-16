---
'@kramahq/server': patch
---

Helm chart and runbook for the sandbox node pool: values for the node selector and tolerations, the PriorityClasses (active above warm), pool autoscaling, the dense tier, classes and metrics, a RuntimeClass `scheduling` block so a sandbox lands only on gVisor-capable nodes, and RBAC for a run's place in a dense sandbox. The runbook explains the cluster autoscaler and Karpenter set-up.
