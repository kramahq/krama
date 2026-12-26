---
'kramahq': patch
'@kramahq/runner-cli': patch
'@kramahq/sdk': patch
'@kramahq/contract': patch
---

Dependencies with known security problems are updated. The most important one is `cross-spawn`, which starts the agents on Windows. The sandbox image (`deploy/images/runner`) builds again.
