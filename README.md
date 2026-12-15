# Krama

An open-source, A2A-native factory that turns packaged, versioned agent teams into reviewed deliverables.

> **Status:** early alpha, run from a checkout. Follow progress at https://github.com/kramahq.

## Try it

```
pnpm install && pnpm build
node apps/cli/dist/main.js serve --pack <path to a pack folder>
node apps/cli/dist/main.js packs
node apps/cli/dist/main.js run <packId> --input "What to do" --watch
node apps/cli/dist/main.js inbox
```

The agents are [a2a-wrapper](https://github.com/shashikanth-gs/a2a-wrapper) command-line tools (`a2a-claude`, `a2a-codex`, `a2a-copilot` and others); install the ones your pack uses and sign in to them first. Data is kept in an embedded database under `~/.krama`; pass `--database-url` to use Postgres. Guides are in [krama-docs](https://github.com/kramahq/krama-docs). The published entry point will be `npx kramahq` (Windows, Linux and macOS).

Licensed under [Apache-2.0](LICENSE).

## Development

Requires Node 22+ and pnpm.

```
pnpm install
pnpm build && pnpm test && pnpm lint
```

`pnpm lint` also enforces the package dependency rule (`.dependency-cruiser.cjs`). Commits use Conventional Commits and a DCO sign-off (`git commit -s`). See the [contributing guide](https://github.com/kramahq/.github/blob/main/CONTRIBUTING.md).
