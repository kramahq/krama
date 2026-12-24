# @kramahq/sdk

A typed TypeScript client for the Krama API. It covers packs, runs, the Inbox (decisions), artifacts and the live event stream, and has a method for every operation of the contract.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Developers who start runs, read the Inbox or follow events from their own code.

## Install

```sh
npm i @kramahq/sdk
```

To work on it, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { createClient } from '@kramahq/sdk';

const client = createClient({
  baseUrl: 'http://127.0.0.1:4747/api/v1',
  token: process.env.KRAMA_TOKEN, // the server writes one to ~/.krama/token
});

const packs = await client.packs.list();
console.log(packs.items.map((p) => p.id));

const waiting = await client.decisions.list({ status: ['pending'] });
console.log(waiting.items.length, 'waiting for a person');
```

A failed call throws an `ApiError`. `client.events(...)` opens the event stream and resumes it after a drop.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/sdk)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).

## Author

Krama is made by [Shashi Kanth G S](https://www.allsrc.dev/). Find me on [allsrc.dev](https://www.allsrc.dev/), [GitHub](https://github.com/shashikanth-gs), [LinkedIn](https://www.linkedin.com/in/shashikanthgs/).
