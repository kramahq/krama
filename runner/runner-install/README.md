# @kramahq/runner-install

The one-command installers of the Krama runner (`install.sh` and `install.ps1`) and the code that fills in the server's address. A Krama server hands the scripts out at `/install.sh` and `/install.ps1`; each downloads the runner for the machine's system, checks its checksum, and signature when a release key is set, then attaches the computer.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and operators who host the installers for their own server.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { installCommand } from '@kramahq/runner-install';

// The line to show a person who wants a runner on their computer.
console.log(installCommand('sh', 'https://krama.example.com'));
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/runner-install)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
