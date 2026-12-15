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

### Tests

`pnpm test` is the development loop and is kept fast: it runs every package, but the slow tests are left out. These are the multi-step flows over real `git` processes, server restarts, real timers and child processes, and the repeats of a behaviour that a quicker test already covers. Each area keeps at least one quick test in the default run.

Run everything, as CI and the release check do, with the opt-in flag:

```
KRAMA_SLOW_TESTS=1 pnpm test              # macOS and Linux
$env:KRAMA_SLOW_TESTS = '1'; pnpm test  # PowerShell
```

A test is moved behind the flag with `it.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')` (or the `slowIt` helper at the top of the file); it is never deleted or loosened. Set `KRAMA_TEST_POSTGRES_URL` as well to run the store contract suites against a hosted Postgres. Tests that need a real agent (`KRAMA_SMOKE=1`) are separate and never run in CI.

### Lint and commits

`pnpm lint` also enforces the package dependency rule (`.dependency-cruiser.cjs`). Commits use Conventional Commits and a DCO sign-off (`git commit -s`). See the [contributing guide](https://github.com/kramahq/.github/blob/main/CONTRIBUTING.md).
