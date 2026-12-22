# @kramahq/runner-ws

The runner link over a WebSocket ([ADR-0035](https://github.com/kramahq/krama-docs/blob/main/adr/0035-agents-run-under-runners-that-dial-out.md)).
It imports only `@kramahq/runner-link`, `ws` and `https-proxy-agent` (no native modules).

## Runner side

```ts
import { webSocketConnector } from '@kramahq/runner-ws';

const connect = webSocketConnector({
  url: 'wss://krama.example.com/api/v1/runners/connect',
  headers: () => ({ authorization: `Bearer ${token()}` }),
  onError: (e) => console.error(e.message), // why an attempt failed; the link retries by itself
});
// pass `connect` to RunnerLink / LinkedRunner
```

- **Outbound only.** Nothing listens.
- **Proxies.** `HTTPS_PROXY` (`HTTP_PROXY` for `ws://`), `ALL_PROXY` and `NO_PROXY` are read from the environment, in
  upper or lower case; `proxy:` overrides them (`false`: none). The proxy must speak HTTP CONNECT (an `http://` or
  `https://` address, with `user:password@` when it needs it). SOCKS is not supported. `NO_PROXY` takes `*`, host names
  (subdomains included), IP addresses and `:port`; not address ranges.
- **Certificates are always checked.** A private authority is added to the usual ones with `ca` or `caFile`, or with
  Node's `NODE_EXTRA_CA_CERTS` (and `NODE_USE_SYSTEM_CA=1` for the operating system's store). There is no way to switch
  checking off.
- **Plain `ws://`** is accepted only for loopback, unless `allowInsecure` is set.
- **Keep-alive.** A ping every 20 s; the socket is cut when nothing arrives for 60 s.
- **Failures** reject with `WebSocketConnectError`: a message that says what to do, the HTTP status, and `retryable`
  (false for a refused credential, an unknown address or an untrusted certificate).

## Control plane side

```ts
import { webSocketTransport } from '@kramahq/runner-ws';
hub.accept(webSocketTransport(socket), identity); // `socket` is an accepted `ws` WebSocket
```

Messages are text only (a binary message closes the socket with 1003). Close, error and a cut connection all end in one
`onClose` with a reason.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`. This package is pre-1.0 and its API can change in any release.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/protocol/runner-ws)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
