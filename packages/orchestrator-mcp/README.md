# @kramahq/orchestrator-mcp

The [MCP](https://modelcontextprotocol.io) server and prompts that give an orchestrator agent its Krama tools: delegating to sub-agents, recording the outcome of a phase, asking a person for a decision, creating schedules, sleeping until a time, and reading attached files. It also holds the guide every agent is told.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who build a runner or a control plane that must hand an agent Krama's tools.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/orchestrator-mcp)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
