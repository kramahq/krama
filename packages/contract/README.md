# @kramahq/contract

The Krama API contract: the Zod schemas for every request and response, the route table, the generated OpenAPI 3.1 document and JSON Schemas for backend descriptors. The server, the SDK and the web app all read it, so they agree on one definition of the API.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Developers who build against the Krama API and want the types and runtime validation. Most people use [`@kramahq/sdk`](https://github.com/kramahq/krama/tree/main/packages/sdk) instead, which is built on this.

## Install

```sh
npm i @kramahq/contract
```

To work on it, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { API_VERSION, createRun } from '@kramahq/contract';

// Validate the body of POST /api/v1/runs before you send it.
const body = createRun.parse({
  packId: 'pack_deck',
  input: { text: 'Make a deck about the Q3 results' },
  budget: { max: 5 },
});

console.log(API_VERSION, body.packId); // v1 pack_deck
```

`buildOpenApi()` returns the OpenAPI document built from the same schemas.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/contract)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).

## Author

Krama is made by [Shashi Kanth G S](https://www.allsrc.dev/). Find me on [allsrc.dev](https://www.allsrc.dev/), [GitHub](https://github.com/shashikanth-gs), [LinkedIn](https://www.linkedin.com/in/shashikanthgs/).
