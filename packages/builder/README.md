# @kramahq/builder

Edits a Krama pack file without losing what you did not touch. A change names a path in the YAML and is applied to the text itself, so comments, key order, quoting and spacing stay as written. It also builds an outline of a pack (the team, who calls whom, the order of work) for the web app, even when the pack has problems.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Developers who write editors for pack files.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { applyTextEdits } from '@kramahq/builder';

const text = '# keep me\nname: demo\nversion: 0.1.0\n';
const result = applyTextEdits(text, [{ op: 'set', path: ['version'], value: '0.2.0' }]);

console.log(result.text); // the comment and the other lines are unchanged
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/builder)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
