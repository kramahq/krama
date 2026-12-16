---
'@kramahq/runner-container': minor
---

A sandbox started before its run existed (a warm pool member) waits for `KRAMA_JOIN_FILE`, a file the provisioner writes into the running sandbox with the runner id and join token, then carries on as if they had been in its environment.
