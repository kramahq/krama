# @kramahq/pack

Reads, validates and describes Krama packs. A pack is a folder with a `krama-pack.yaml` that names an orchestrator and the agents it can call. This package parses that file, loads a pack folder against the known backends, lists what a pack asks permission for, and compares two versions of a pack.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Developers who write tools that check or inspect packs. `krama pack validate` in [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) uses it.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { parsePackText } from '@kramahq/pack';

const { file, issues } = parsePackText(`
name: demo
version: 0.1.0
description: A one-agent pack
orchestrator: lead
agents:
  lead:
    role: orchestrator
    config: {}
`);

console.log(file?.name, file?.orchestrator, issues); // demo lead []
```

`loadPackDir(dir, env)` loads a folder and `permissionSurface` lists what the pack asks for.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/pack)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
