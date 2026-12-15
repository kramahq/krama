---
'@kramahq/runner-container': minor
---

The runner as a container's main program: reads the control plane's address and a one-time join token from its environment, starts a `hosted` `LinkedRunner`, and stops its agents on SIGTERM. The connector is injected; until the WebSocket transport (M13.3a) lands, the default connector says so and refuses to start.
