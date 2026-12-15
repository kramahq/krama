---
'@kramahq/deploy-images': minor
---

The runner and server container images, for `linux/amd64` and `linux/arm64`: multi-stage Dockerfiles with a pinned Node base (by digest), the `a2a-claude` and `a2a-codex` wrappers locked with their dependencies, a non-root user, a read-only root friendly layout and no package manager left in the final stage, and a Node script (`deploy/images/scripts/build-images.mjs`) that builds them with `docker buildx` or Podman and pushes only when asked.
