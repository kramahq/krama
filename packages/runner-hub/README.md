# @kramahq/runner-hub

The control plane's end of the runner link: the registry of connected runners, A2A traffic and relays over the link, join tokens, and the remote agent runtime that starts agents on a runner. It is the counterpart of [`@kramahq/runner-core`](https://github.com/kramahq/krama/tree/main/runner/runner-core).

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who embed the control plane.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/runner-hub)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
