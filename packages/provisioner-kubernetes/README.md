# @kramahq/provisioner-kubernetes

Creates one sandbox for each hosted run on Kubernetes, behind the engine's `RunnerProvisioner` port: a namespace for each organisation with a quota and a default-deny network policy, and a pod (or an agent-sandbox `Sandbox`) that runs the Krama runner image under gVisor.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Operators who run agents on a cluster get this through the server. It is a package for contributors and for developers who embed the control plane.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Use it from the server

You do not call it yourself: start the server with `--provisioner kubernetes`. The settings, the Helm chart, the RBAC and a first run on MicroK8s or k3s are in the [Kubernetes runbook](https://github.com/kramahq/krama/blob/main/deploy/kubernetes/RUNBOOK.md) and [`deploy/README.md`](https://github.com/kramahq/krama/blob/main/deploy/README.md).

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/provisioner-kubernetes)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
