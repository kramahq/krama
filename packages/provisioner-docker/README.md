# @kramahq/provisioner-docker

Creates one locked-down sandbox container for each hosted run, through the Docker Engine API (Docker, or Podman's compatible socket), behind the engine's `RunnerProvisioner` port. The container runs the Krama runner image, and is removed when the run ends.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Operators who run agents in containers get this through the server. It is a package for contributors and for developers who embed the control plane.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Use it from the server

You do not call it yourself: start the server with the Docker provisioner.

```sh
node apps/server/dist/main.js --provisioner docker --runner-image ghcr.io/kramahq/runner:<version> \
  --hosted-packs '*' --runner-control-url ws://host.docker.internal:4747/api/v1/runners/connect
```

The settings, what the container is allowed and the limits of Docker's network controls are in [`deploy/README.md`](https://github.com/kramahq/krama/blob/main/deploy/README.md).

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/provisioner-docker)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
