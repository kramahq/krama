# @kramahq/scheduler

Fire times for Krama's schedules (cron with a time zone, fixed interval and one-off), a check that a schedule is valid, and a ticker that claims and runs due jobs.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Developers who need to show or compute when a Krama schedule fires.

## Install

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

Before then, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Example

```ts
import { previewFires } from '@kramahq/scheduler';

const trigger = { type: 'cron', expression: '0 9 * * 1-5', timezone: 'Europe/London' } as const;
const next = previewFires(trigger, new Date('2026-01-05T00:00:00Z'), 3);

console.log(next.map((d) => d.toISOString()));
// [ '2026-01-05T09:00:00.000Z', '2026-01-06T09:00:00.000Z', '2026-01-07T09:00:00.000Z' ]
```

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/scheduler)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
