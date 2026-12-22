# Krama

**Claude plans. Codex builds. You decide.**

Krama is an open-source control plane for the coding agents you already use. It runs a team of them (Claude Code, Codex, GitHub Copilot, OpenCode, Antigravity) as one piece of work, asks you when they need a decision, and keeps a record of what they did and what it cost.

> **Status: early alpha.** Krama is pre-1.0. Expect rough edges and changes between releases. Run it on a machine you control, and read the [security policy](https://github.com/kramahq/.github/blob/main/SECURITY.md) before you expose it to a network.

## What it does

- **Packs.** A team of agents is described in a versioned folder, a _pack_, that Krama installs from git. The pack names an orchestrator and the agents it can call.
- **Inbox.** When an agent asks a question or needs an approval, it lands in one Inbox, in the web app or on the command line.
- **Runners that dial out.** Agents run on a runner: this machine, a container, or a Kubernetes sandbox. A runner connects out to the server, so it needs no inbound port.
- **A record you can check.** Run transcripts are kept without loss, and the audit log is hash-chained so you can verify an exported bundle.
- **Cost and budget.** Cost is what the provider reports (not every backend reports one), and a budget cap is enforced.
- **Organisations and roles.** People sign in, belong to organisations and have roles.

## Two example runs

**Software.** The `sdlc` pack takes a Jira story from analysis to testing. A lead plans the work and hands it to specialists, and when the team needs a decision, such as which auth flow to build, the run stops and the question waits in your Inbox.

![The Inbox, with a question from the lead waiting for an answer](https://raw.githubusercontent.com/kramahq/krama-docs/main/site/assets/screens/inbox.webp)

**Not code.** The `deck` pack turns a spreadsheet and a brief into a board presentation. A researcher writes the briefing, a writer drafts the outline, you approve it, and a designer builds the deck. The lead checks every number on a slide against the briefing.

![The Live view of a deck run, waiting for the outline to be approved](https://raw.githubusercontent.com/kramahq/krama-docs/main/site/assets/screens/deck.webp)

The screens show sample data. The packs are in [krama-packs](https://github.com/kramahq/krama-packs).

## Quick start

You need:

- Node.js 24 or newer, git, and pnpm 10 (`corepack enable` provides it).
- For a real run, one or more agent wrappers and their sign-in. Krama talks to each coding agent through an [a2a-wrapper](https://github.com/shashikanth-gs/a2a-wrapper) command-line tool. Each backend's page in the [backend reference](https://github.com/kramahq/krama-docs/blob/main/docs/reference/backends/index.md) gives its install command and sign-in steps.

### See it run, with no agent and no sign-in

```sh
git clone https://github.com/kramahq/krama.git
cd krama
pnpm install && pnpm build
pnpm demo
```

`pnpm demo` runs a small team of built-in demo agents through a run in the terminal, including a decision. It starts no real agent and spends nothing.

### Run a real pack

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

```sh
npx kramahq serve --pack ./my-pack
```

From a checkout, after the build above:

```sh
git clone https://github.com/kramahq/krama-packs.git ../krama-packs
node apps/cli/dist/main.js pack validate ../krama-packs/deck
node apps/cli/dist/main.js serve --pack ../krama-packs/deck
```

`serve` prints a sign-in link for the web app (on `http://127.0.0.1:4747` by default) and keeps the data in `~/.krama`. In a second terminal:

<!-- NPM-PLACEHOLDER: not published yet; remove this note at first release -->

> Not on npm yet. Until the first release, run from a checkout.

```sh
npx kramahq run pack_deck --input "What to do" --watch
npx kramahq inbox
```

From a checkout, use `node apps/cli/dist/main.js` in place of `npx kramahq`:

```sh
node apps/cli/dist/main.js run pack_deck --input "What to do" --watch
node apps/cli/dist/main.js inbox
```

`krama --help` lists every command. [Getting started](https://github.com/kramahq/krama-docs/blob/main/docs/guides/getting-started.md) walks through the same steps with more detail, and the [command line reference](https://github.com/kramahq/krama-docs/blob/main/docs/guides/cli.md) covers every flag. The server uses an embedded database by default; pass `--database-url` to use Postgres.

### About subscription sign-ins

An agent wrapper can sign in with a subscription or with an API key. Providers differ on whether a subscription may be used through another tool, and the terms change:

- **GitHub Copilot and OpenAI Codex:** your subscription sign-in can be used, on your own machine.
- **Claude and Antigravity:** use an API key or a cloud or enterprise credential. A consumer subscription is a problem through a third-party tool.
- **OpenCode:** the terms of the model provider behind it apply.

A subscription sign-in is only ever used on the machine of the person it belongs to, never in a hosted sandbox. Your provider's terms are the authority; check them before you rely on a subscription.

## The five backends

| Backend            | Wrapper           | Notes                            |
| ------------------ | ----------------- | -------------------------------- |
| Claude Code        | `a2a-claude`      | Can orchestrate.                 |
| OpenAI Codex       | `a2a-codex`       | Can orchestrate.                 |
| GitHub Copilot     | `a2a-copilot`     | Reports cost itself.             |
| OpenCode           | `a2a-opencode`    | Through its local server.        |
| Google Antigravity | `a2a-antigravity` | Through a managed Python bridge. |

[Adding a backend](https://github.com/kramahq/krama-docs/blob/main/docs/guides/adding-a-backend.md) explains how to support another one.

## Documentation, packs and decisions

- [krama-docs](https://github.com/kramahq/krama-docs): guides, concepts, reference and the [architecture decision records](https://github.com/kramahq/krama-docs/tree/main/adr). The `ADR-nnnn` numbers in this repository's code and docs refer to those records.
- [krama-packs](https://github.com/kramahq/krama-packs): first-party packs, installed from git.
- In this repository: [`docs/`](docs) (design notes and the [release checklist](docs/release-checklist.md)), [`deploy/`](deploy/README.md) (images, Helm chart, Kubernetes runbook) and [`runner/`](runner/README.md).

## Repository layout

| Path        | What is in it                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/`     | `server` (the control plane and its HTTP API), `ui` (the web app), `cli` (the `kramahq` package, with the `krama` command) and `mock` (a mock of the API for developing the UI; not published).  |
| `packages/` | Libraries the apps share: `contract` (API schemas), `sdk` (typed client), `engine` (runs, phases, decisions, audit), `gateway` (talking to agents over A2A), `store`, `pack`, `git`, and others. |
| `protocol/` | The runner protocol and its link, `runner-protocol`, `runner-link` and `runner-ws`.                                                                                                              |
| `runner/`   | What runs on an agent's machine: the agent runtime, the runner core and CLI, identity, the container entry point and the install scripts. Imports only `protocol/`.                              |
| `ee/`       | Reserved for source-available enterprise features. Empty today.                                                                                                                                  |
| `deploy/`   | Container images, the Helm chart and the Kubernetes runbook.                                                                                                                                     |
| `docs/`     | Design notes and the release checklist.                                                                                                                                                          |

The dependency rules between these zones are enforced by `pnpm lint`.

## Development

Requires Node 24 or newer and pnpm 10.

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

`pnpm lint` also enforces the package dependency rule (`.dependency-cruiser.cjs`). Commits use Conventional Commits. See the [contributing guide](https://github.com/kramahq/.github/blob/main/CONTRIBUTING.md).

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/kramahq/.github/blob/main/CONTRIBUTING.md) and the [code of conduct](https://github.com/kramahq/.github/blob/main/CODE_OF_CONDUCT.md). Commits are signed off (`git commit -s`) under the Developer Certificate of Origin. For help, see [SUPPORT](https://github.com/kramahq/.github/blob/main/SUPPORT.md); for how the project is run, see [GOVERNANCE](https://github.com/kramahq/.github/blob/main/GOVERNANCE.md).

## Security

Please do not open a public issue for a vulnerability. Report it privately as described in the [security policy](https://github.com/kramahq/.github/blob/main/SECURITY.md).

## Licence

The core is licensed under [Apache-2.0](LICENSE). The `ee/` directory has its own, separate licence (see [`ee/LICENSE`](ee/LICENSE)).
