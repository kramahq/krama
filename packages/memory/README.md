# @kramahq/memory

Plain-file memory for Krama agents. A record is a text file with a small header. Records live at levels (the project, the agent, and the agent inside a project), and a brief is compiled from them for an agent's next run. A record that looks like it holds a credential is refused.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who read or write the memory folder of a Krama install.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { levelOf } from '@kramahq/memory';

console.log(levelOf('projects/web/notes.md')); // { level: 'project', project: 'web' }
console.log(levelOf('agents/lead/projects/web/x.md'));
// { level: 'agent-in-project', project: 'web', agent: 'lead' }
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/memory)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
