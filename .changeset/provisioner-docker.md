---
'@kramahq/provisioner-docker': minor
---

The Docker and Podman adapter of `RunnerProvisioner`: one sandbox container per run through the Engine API (socket, named pipe or TCP), not privileged, with no capabilities, no new privileges, a read-only root, a per-run workspace volume, memory, CPU and process limits, a private network with no traffic between sandboxes, the join token only in the container's environment, removal on release, a lifetime, and recovery of orphaned containers and volumes.
