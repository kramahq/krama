# @kramahq/git

Git for Krama: it fetches packs and agents from git at pinned refs, keeps a lock of what was fetched, checks a remote against policy, and scans text for credentials before it is committed or shared.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who need the same source handling Krama uses.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { normalizeRemote, scanText } from '@kramahq/git';

console.log(normalizeRemote('git@github.com:Acme/Repo.git')); // github.com/acme/repo

// A finding names the file and line, never the value.
console.log(scanText('.env', 'API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'));
// [ { path: '.env', line: 1, what: 'an API key' } ]
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/git)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
