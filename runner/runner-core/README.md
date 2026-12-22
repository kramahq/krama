# @kramahq/runner-core

The heart of a Krama runner. It runs agents for runs through [`@kramahq/agent-runtime`](https://github.com/kramahq/krama/tree/main/runner/agent-runtime) and stands between them and the control plane: it gives each agent loopback stand-ins for the MCP endpoint, the event sink and artifacts, keeps events in a bounded spool while the control plane is unreachable, and enforces the machine's own policy (`runner.yaml`) and its list of approved bundles.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who build a runner. People who want a runner on their machine install [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/runner-core)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
