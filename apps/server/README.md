# @kramahq/server

The Krama control plane as a package: the HTTP API (under `/api/v1`), the web app, runs, the Inbox, the audit record and cost, over an embedded database or Postgres. `kramahq` bundles it; this package is for people who want the server on its own or inside their own program.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Operators who run the server without the `kramahq` command line, for example from a container, and developers who start it from code.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

```sh
npm i @kramahq/server
```

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { serve } from '@kramahq/server';

const server = await serve({
  argv: ['--home', './krama-data', '--port', '4747', '--pack', './my-pack'],
});
console.log(server.url); // http://127.0.0.1:4747

// Later: stop accepting requests, then agents and the database.
await server.close();
```

The same flags as `krama serve` (`--database-url`, `--no-ui`, `--provisioner` and the rest) go in `argv`. The access token is written to `<home>/token` the first time the server starts.

## Command line

The package provides two commands. `krama-server` is the server with the flags of `krama serve`; `krama-demo` runs a small team of built-in demo agents through a run in the terminal, with no real agent.

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

```sh
npx krama-server --home ./krama-data --pack ./my-pack
```

From a checkout: `node apps/server/dist/main.js --home ./krama-data --pack ./my-pack` (after `pnpm install && pnpm build`).

The images and Helm chart are in [`deploy/`](https://github.com/kramahq/krama/tree/main/deploy).

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/apps/server)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
