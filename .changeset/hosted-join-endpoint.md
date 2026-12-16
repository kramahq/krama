---
'@kramahq/server': minor
'@kramahq/runner-hub': minor
'@kramahq/runner-container': minor
'@kramahq/provisioner-docker': minor
---

Hosted sandboxes connect over the WebSocket. `GET /api/v1/runners/connect` exists whenever a provisioner is configured and takes the one-time join token as the bearer credential: the hub checks it before the upgrade (`peekJoin`) and admits the runner as `hosted` for its one run; an admin token is accepted only with `--dev-runner-connect`. The runner container dials with `@kramahq/runner-ws`, and the Docker adapter allows a plain `ws://` address on the container network. The token works once, so a runner whose link is lost exits (M13.3b replaces this with runner identity).
