# @kramahq/runner-identity

How a Krama runner proves who it is (ADR-0038, ADR-0035). It is a library for the runner CLI; it prints nothing, prompts for nothing and opens no browser.

```ts
import { FileKeyStore, attachWithBrowser, RunnerCredentials } from '@kramahq/runner-identity';

const keyStore = new FileKeyStore(join(homedir(), '.krama', 'runner', 'identity.json')); // 0600
const identity = await attachWithBrowser({
  issuer: 'https://krama.example.com',
  machineName: 'Ana’s MacBook',
  keyStore,
  openUrl: (url) => openInBrowser(url), // the CLI decides how
});

const credentials = new RunnerCredentials({ identity, keyStore });
const headers = await credentials.connectHeaders(); // { authorization: 'DPoP …', dpop: '…' } for one connection
credentials.watch((token) => …);                    // keeps a token fresh in the background
if (credentials.keyIsDue()) await credentials.rotateKey();
```

- **Attach**: `attachWithBrowser` (loopback redirect on a random `127.0.0.1` port, PKCE S256, `state` and `iss` checked), `attachWithDevice` (RFC 8628; `onUserCode` shows the code), `attachWithEnrolment` (a one-time `kre_…` token, with the machine's new key). Each makes the key on this machine, registers only its public half, and saves the identity through the `KeyStore`.
- **Identity for months**: no refresh token and no long-lived bearer secret. The runner signs a `private_key_jwt` assertion with its device key and gets a 15-minute access token bound to that key (DPoP); it renews before expiry by doing it again. `RunnerRevokedError` means the server no longer accepts the runner: attach again.
- **Keys**: Ed25519 by default (`generateDeviceKey('ES256')` for P-256). `rotateKey()` replaces the key with both keys signing; rotate every 30 to 90 days (`keyIsDue()`).
- **Key stores**: `FileKeyStore` (JSON, directory `0700`, file `0600`, replaced atomically; on Windows the user's profile ACL applies), `MemoryKeyStore`. The CLI adds the macOS Keychain, Windows DPAPI and the Linux Secret Service behind the same `KeyStore` interface.
- **Never trusted from the server**: the server's metadata must name its own host; plain `http` is accepted only for a server on this machine.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli) and [`@kramahq/runner-cli`](https://github.com/kramahq/krama/tree/main/runner/runner-cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`. This package is pre-1.0 and its API can change in any release.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/runner-identity)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
