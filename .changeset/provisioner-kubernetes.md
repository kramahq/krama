---
'@kramahq/provisioner-kubernetes': minor
---

The Kubernetes adapter of `RunnerProvisioner`: one sandbox per run in a namespace per organisation, in `pod` mode (a plain Pod) or `agent-sandbox` mode (a Sandbox of the Kubernetes SIG Apps project, or a claim on the organisation's own warm pool). Each namespace gets a ResourceQuota, a LimitRange, a default-deny NetworkPolicy with DNS, control-plane and configured egress allowed (the cloud metadata address always blocked), and the restricted Pod Security level. The join token travels in a Secret the pod mounts as a file (or through the exec stream for a warm sandbox), never in a label, an annotation or a log; sandboxes are non-root, read-only, drop all capabilities, have no service-account token, and use a gVisor runtime class by default. Orphans are removed by owner label.
