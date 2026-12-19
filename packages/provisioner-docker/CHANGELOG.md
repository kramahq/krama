# @kramahq/provisioner-docker

## 0.1.0

### Minor Changes

- 0b45558: Hosted sandboxes connect over the WebSocket. `GET /api/v1/runners/connect` exists whenever a provisioner is configured and takes the one-time join token as the bearer credential: the hub checks it before the upgrade (`peekJoin`) and admits the runner as `hosted` for its one run; an admin token is accepted only with `--dev-runner-connect`. The runner container dials with `@kramahq/runner-ws`, and the Docker adapter allows a plain `ws://` address on the container network. The token works once, so a runner whose link is lost exits (M13.3b replaces this with runner identity).
- 564b710: The Docker and Podman adapter of `RunnerProvisioner`: one sandbox container per run through the Engine API (socket, named pipe or TCP), not privileged, with no capabilities, no new privileges, a read-only root, a per-run workspace volume, memory, CPU and process limits, a private network with no traffic between sandboxes, the join token only in the container's environment, removal on release, a lifetime, and recovery of orphaned containers and volumes.

### Patch Changes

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
