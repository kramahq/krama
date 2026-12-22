# @kramahq/agent-runtime

Starts and supervises A2A wrapper agents on one machine: the process manager, the port allocator, the process ledger that finds orphans after a crash, stopping a whole process tree, workspaces, direct launch on Windows, the backend descriptors for the five backends and their registry, and the prerequisite checks of each backend. It imports nothing of the control plane, so every runner can use it.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who build a runner. Runners and the server use it for you.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { BackendRegistry } from '@kramahq/agent-runtime';

const registry = BackendRegistry.withBuiltins();
console.log(registry.list().map((b) => b.id));
// [ 'a2a-antigravity', 'a2a-claude', 'a2a-codex', 'a2a-copilot', 'a2a-opencode' ]
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/agent-runtime)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
