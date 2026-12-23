# @kramahq/gateway

How the Krama server talks to agents over [A2A](https://a2a-protocol.org): the gateway and its codec, agent card checks and trust, authentication, and the egress policy that decides which hosts the server may reach. It was split from the former `@kramahq/agents` package, together with [`@kramahq/agent-runtime`](https://github.com/kramahq/krama/tree/main/runner/agent-runtime).

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who embed the control plane. It is not needed to run Krama.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { isPublicAddress } from '@kramahq/gateway';

// The egress checks judge an address before the server connects to it.
console.log(isPublicAddress('93.184.216.34')); // true
console.log(isPublicAddress('10.0.0.5')); // false: a private address
console.log(isPublicAddress('::ffff:127.0.0.1')); // false: loopback inside an IPv6 form
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/gateway)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
