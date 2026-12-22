# @kramahq/artifacts-fs

Filesystem storage for Krama: run artifacts (files that agents produce and people attach), audit blobs and the snapshots that let a waiting run give its sandbox back. It implements the storage ports of [`@kramahq/engine`](https://github.com/kramahq/krama/tree/main/packages/engine).

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who embed the control plane. The server uses it for its data folder.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/artifacts-fs)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
