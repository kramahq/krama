# @kramahq/runner-container

## 0.1.0

### Minor Changes

- 0b45558: Hosted sandboxes connect over the WebSocket. `GET /api/v1/runners/connect` exists whenever a provisioner is configured and takes the one-time join token as the bearer credential: the hub checks it before the upgrade (`peekJoin`) and admits the runner as `hosted` for its one run; an admin token is accepted only with `--dev-runner-connect`. The runner container dials with `@kramahq/runner-ws`, and the Docker adapter allows a plain `ws://` address on the container network. The token works once, so a runner whose link is lost exits (M13.3b replaces this with runner identity).
- cb25244: The runner as a container's main program: reads the control plane's address and a one-time join token from its environment, starts a `hosted` `LinkedRunner`, and stops its agents on SIGTERM. The connector is injected; until the WebSocket transport (M13.3a) lands, the default connector says so and refuses to start.
- a215e49: Follow-ups to the rescue channel (#146). The web app shows a machine whose WebSocket is blocked as "Reaching Krama through the fallback", with the server's hint for anyone and the reason, attempts and times for administrators, instead of plain "offline". `krama runner status` says when the runner reaches Krama through the fallback and why (`--verbose` adds the detail). The container runner (hosted sandboxes) and the development runner offer the `rescue` feature too, polling with the same credential as their connection. With several server replicas, each tells the others which runners poll its rescue desk, so any replica lists them, and a replica that wants a runner whose poll another replica holds asks that replica to nudge it.
- 14ca32c: A sandbox started before its run existed (a warm pool member) waits for `KRAMA_JOIN_FILE`, a file the provisioner writes into the running sandbox with the runner id and join token, then carries on as if they had been in its environment.

### Patch Changes

- Updated dependencies [c4f0b0e]
- Updated dependencies [cdc22b8]
- Updated dependencies [c260312]
- Updated dependencies [c4f0b0e]
- Updated dependencies [7c4940c]
- Updated dependencies [8e93198]
- Updated dependencies [bad7964]
- Updated dependencies [71e53d2]
- Updated dependencies [5c03fba]
- Updated dependencies [777e088]
- Updated dependencies [4fc4a54]
- Updated dependencies [8387cff]
- Updated dependencies [14246f0]
- Updated dependencies [ed88cf6]
- Updated dependencies [275884c]
- Updated dependencies [c9728c7]
- Updated dependencies [37f313a]
- Updated dependencies [c260312]
- Updated dependencies [97cec89]
- Updated dependencies [e8a572d]
- Updated dependencies [26a3d2e]
- Updated dependencies [1158b60]
- Updated dependencies [cc5a6a9]
- Updated dependencies [3037835]
- Updated dependencies [f4ed4cf]
- Updated dependencies [f201b6b]
- Updated dependencies [018eb5d]
- Updated dependencies [64fbe51]
- Updated dependencies [84aec31]
- Updated dependencies [091d128]
- Updated dependencies [c260312]
- Updated dependencies [38161a6]
  - @kramahq/agent-runtime@0.4.0
  - @kramahq/runner-core@0.1.0
  - @kramahq/runner-protocol@0.1.0
  - @kramahq/runner-link@0.1.0
  - @kramahq/runner-ws@0.1.0
