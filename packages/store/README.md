# @kramahq/store

Krama's persistence on Postgres or on the embedded PGlite database: migrations, the repositories for runs, decisions, artifacts, schedules, identity, runners and organisations, the event log and the hash-chained audit ledger. Each organisation's rows are separated by row-level security.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who embed the control plane. The server opens its own store.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { openPglite } from '@kramahq/store';

// An embedded database in a folder (omit the folder for an in-memory one).
const opened = await openPglite('./krama-db');
// opened.store, opened.events, opened.memory and opened.ledger are ready to use.
// openPostgres(connectionString) opens the same set on Postgres.
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/store)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
