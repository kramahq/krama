# @kramahq/runner-container

The Krama runner as a container's main program: a hosted runner that reads the control plane's address and a one-time join token from its environment, dials out, runs the agents of one run and stops them on `SIGTERM`. The runner image in [`deploy/images/runner`](https://github.com/kramahq/krama/tree/main/deploy/images/runner) runs it.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Operators who build their own runner image. The Docker and Kubernetes provisioners start the official one for you.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside the runner container image (`deploy/images/runner`).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Environment

Required: `KRAMA_CONTROL_URL`, `KRAMA_JOIN_TOKEN` (or `KRAMA_JOIN_TOKEN_FILE`) and `KRAMA_RUNNER_ID`. Optional: `KRAMA_ORG_ID`, `KRAMA_RUN_ID`, `KRAMA_RUNNER_DATA`, `KRAMA_MAX_AGENTS`, `KRAMA_BACKENDS`, `KRAMA_LINK_LOST_EXIT_MS`. The command is `krama-runner-container`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/runner-container)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
