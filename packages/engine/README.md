# @kramahq/engine

The core of Krama. It holds the rules of a run: the run and phase state machines, decisions, budget and cost, quotas, placement of agents, organisations and roles, the hash-chained audit record and its export bundles, and the ports (interfaces) the rest of Krama plugs into. It does no input or output of its own: it depends only on [`@kramahq/contract`](https://github.com/kramahq/krama/tree/main/packages/contract), and other packages supply the database, the network and the processes.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who write an adapter for one of its ports. Applications use the server or the SDK instead.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { aggregateUsage } from '@kramahq/engine';

// Usage is summed per unit; units are never mixed.
const total = aggregateUsage([
  [{ unit: 'tokens', quantity: 200 }],
  [
    { unit: 'tokens', quantity: 190 },
    { unit: 'usd', quantity: 0.02 },
  ],
]);
console.log(total); // [ { unit: 'tokens', quantity: 390 }, { unit: 'usd', quantity: 0.02 } ]
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/engine)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
