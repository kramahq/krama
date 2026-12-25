<div align="center">
  <img src=".github/assets/logo.svg" alt="Krama" width="72">

  <h1>Claude plans. Codex builds. You decide.</h1>

  <p>Krama is an open-source control plane that runs the coding agents you already use as one team.<br>Keep the team in git, and the people you work with can run it too.</p>

  <p>
    <a href="#quick-start"><strong>Quick start</strong></a> ·
    <a href="https://github.com/kramahq/krama-docs/blob/main/docs/guides/getting-started.md">Docs</a> ·
    <a href="https://github.com/kramahq/krama-packs">Packs</a> ·
    <a href="#what-you-get">What you get</a> ·
    <a href="https://github.com/kramahq/krama/discussions">Discussions</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/kramahq/krama" alt="Licence: Apache-2.0"></a>
    <a href="https://github.com/kramahq/krama/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/kramahq/krama/ci.yml?branch=main&label=ci" alt="CI status"></a>
    <a href="https://www.npmjs.com/package/kramahq"><img src="https://img.shields.io/npm/v/kramahq" alt="kramahq on npm"></a>
    <img src="https://img.shields.io/badge/status-early%20alpha-orange" alt="Status: early alpha">
    <img src="https://img.shields.io/badge/node-24%2B-brightgreen" alt="Node.js 24 or newer">
    <a href="https://github.com/kramahq/krama/stargazers"><img src="https://img.shields.io/github/stars/kramahq/krama" alt="GitHub stars"></a>
  </p>

  <img src=".github/assets/live.webp" alt="The Live view of a run: the lead hands work to the developer while you watch" width="880">
</div>

Krama runs a team of coding agents (Claude Code, Codex, GitHub Copilot, OpenCode, Antigravity) on one piece of work. It asks you when the team needs a decision, and it keeps a record of what each agent did and what it cost.

- Mix vendors in one run: a lead on one backend hands work to specialists on others.
- Share the team through git: everyone who installs the same version gets the same team file.
- Answer the team's questions in one Inbox, in the web app, on the command line or on a phone.
- Run agents on your laptop, in a container or in a Kubernetes sandbox. Runners connect out, so no inbound port is opened.
- Keep a hash-chained transcript and audit log that you can verify offline.
- Set one budget for the whole team. The run stops and asks when the reported spend reaches it.
- Self-host all of it. The core is Apache-2.0.

> **Status: early alpha.** Krama is pre-1.0. Expect rough edges and changes between releases. Run it on a machine you control, and read the [security policy](https://github.com/kramahq/.github/blob/main/SECURITY.md) before you expose it to a network.

The screens on this page show sample data.

## What you get

[Teams from git](#share-your-team-through-git) · [One Inbox](#one-inbox-for-every-question) · [The record](#a-record-you-can-prove) · [Cost](#reported-cost-or-no-number) · [Not only code](#the-same-team-for-work-that-is-not-code)

### Share your team through git

A team of agents that works on one laptop is hard to hand over. You send the files, then explain how to configure every agent. That does not scale.

A _pack_ keeps the whole team in one folder in git, with a `krama-pack.yaml`: who leads, who may call whom, and each agent's model, instructions, skills and tools. A colleague installs the version you have, pinned to a commit, and Krama runs the same team on their machine. Before a pack installs, Krama shows what it asks for (tools, network hosts, secrets). An update lists the agents whose settings change, and a rollback restores every pin.

<p align="center">
  <img src=".github/assets/consent.webp" alt="The review screen for a pack, listing the tools and hosts it asks for" width="760">
</p>

### One Inbox for every question

When the team needs a decision, the run waits and the question lands in the Inbox: a choice, an approval, a spent budget. Your answer goes back into the run, and the team carries on. Agents that ask for permission can send those prompts there too.

<p align="center">
  <img src=".github/assets/inbox.webp" alt="The Inbox, with a question from the lead waiting for an answer" width="760">
</p>

### A record you can prove

Every run keeps a transcript of what each agent reported, with known secrets masked, and a log of who approved what. Both are hash-chained, and the transcript is sealed when the run ends. Export a run and check it offline with `krama audit verify`. If the chain breaks, the check names the record where it broke.

<p align="center">
  <img src=".github/assets/activity.webp" alt="The Activity tab of a run, with each tool call and its result" width="760">
</p>

### Reported cost, or no number

Cost is the figure each agent reports, and Krama never works one out from a price table. Where an agent reports none, Krama shows none. One budget covers the whole team: when the reported spend reaches it, the team stops and asks you.

<p align="center">
  <img src=".github/assets/cost.webp" alt="The Cost tab of a run, with one agent's cost shown as not reported" width="620">
</p>

### The same team, for work that is not code

A pack decides what the team does. The `sdlc` pack takes a Jira story from analysis to testing. The `deck` pack turns a spreadsheet and a brief into a board presentation: a researcher writes the briefing, a writer drafts the outline, you approve it, and a designer builds the deck. The first-party packs are in [krama-packs](https://github.com/kramahq/krama-packs).

<p align="center">
  <img src=".github/assets/deck.webp" alt="The Live view of a deck run, waiting for the outline to be approved" width="760">
</p>

## Quick start

You need:

- Node.js 24 or newer, git, and pnpm 10 (`corepack enable` provides it).
- For a real run, a sign-in or an API key for at least one coding agent. Krama brings the rest by itself: see [What each agent needs](#what-each-agent-needs).

### See it run, with no agent and no sign-in

```sh
git clone https://github.com/kramahq/krama.git
cd krama
pnpm install && pnpm build
pnpm demo
```

`pnpm demo` runs a small team of built-in demo agents through a run in the terminal, including a decision. It starts no real agent and spends nothing.

With no checkout, `npx kramahq demo` runs the same demo.

### Run a real pack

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

```sh
npx kramahq run pack_deck --input "What to do" --watch
npx kramahq inbox
```

From a checkout, use `node apps/cli/dist/main.js` in place of `npx kramahq`:

```sh
node apps/cli/dist/main.js run pack_deck --input "What to do" --watch
node apps/cli/dist/main.js inbox
```

The web app's **System health** page shows which agents this machine can run, and what to do about one that is not ready.

`krama --help` lists every command. [Getting started](https://github.com/kramahq/krama-docs/blob/main/docs/guides/getting-started.md) walks through the same steps with more detail, and the [command line reference](https://github.com/kramahq/krama-docs/blob/main/docs/guides/cli.md) covers every flag. The server uses an embedded database by default; pass `--database-url` to use Postgres.

### About subscription sign-ins

An agent wrapper can sign in with a subscription or with an API key. Providers differ on whether a subscription may be used through another tool, and the terms change:

- **GitHub Copilot and OpenAI Codex:** your subscription sign-in can be used, on your own machine.
- **Claude and Antigravity:** use an API key or a cloud or enterprise credential. A consumer subscription is a problem through a third-party tool.
- **OpenCode:** the terms of the model provider behind it apply.

A subscription sign-in is only ever used on the machine of the person it belongs to: never in a hosted sandbox, on someone else's shared runner, or by the server itself when several people use it (sign-in is set up, or it holds more than one organisation). There, agents sign in with an API key or a cloud credential. Your provider's terms are the authority; check them before you rely on a subscription.

## What each agent needs

Krama talks to each coding agent through an [a2a-wrapper](https://github.com/shashikanth-gs/a2a-wrapper). You do not install it: Krama fetches the version it was tested with from npm the first time an agent needs it, puts it in `~/.krama/wrappers`, and leaves your global packages alone. A machine you connect does the same.

| Agent              | Comes by itself                             | What you do                                                            |
| ------------------ | ------------------------------------------- | ---------------------------------------------------------------------- |
| Claude Code        | `a2a-claude`, with its own Claude Code      | Sign in, or add an API key. Can orchestrate.                           |
| OpenAI Codex       | `a2a-codex`, with its own Codex             | Sign in, or add an API key. Can orchestrate.                           |
| GitHub Copilot     | `a2a-copilot`, with its own Copilot runtime | Sign in, or add a token. A member of the team, not its lead.           |
| OpenCode           | `a2a-opencode`                              | Install OpenCode, choose its model provider, and run `opencode serve`. |
| Google Antigravity | `a2a-antigravity`, with its Python packages | Install Python 3.10 or newer, and add a Gemini API key.                |

The first download needs the npm registry and can take a minute or so for each agent. Claude's is the largest, close to 500 MB. To use wrappers you installed yourself, set `KRAMA_WRAPPERS=path`; without a way to the registry, Krama also falls back to the ones on your PATH.

[Adding a backend](https://github.com/kramahq/krama-docs/blob/main/docs/guides/adding-a-backend.md) explains how to support another one.

## Documentation, packs and decisions

- [krama-docs](https://github.com/kramahq/krama-docs): guides, concepts, reference and the [architecture decision records](https://github.com/kramahq/krama-docs/tree/main/adr). The `ADR-nnnn` numbers in this repository's code and docs refer to those records.
- [krama-packs](https://github.com/kramahq/krama-packs): first-party packs, installed from git.
- In this repository: [`docs/`](docs) (design notes and the [release checklist](docs/release-checklist.md)), [`deploy/`](deploy/README.md) (images, Kubernetes runbook), the [Helm chart](https://github.com/kramahq/krama-helm) and [`runner/`](runner/README.md).

## Repository layout

| Path        | What is in it                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/`     | `server` (the control plane and its HTTP API), `ui` (the web app), `cli` (the `kramahq` package, with the `krama` command) and `mock` (a mock of the API for developing the UI; not published).  |
| `packages/` | Libraries the apps share: `contract` (API schemas), `sdk` (typed client), `engine` (runs, phases, decisions, audit), `gateway` (talking to agents over A2A), `store`, `pack`, `git`, and others. |
| `protocol/` | The runner protocol and its link, `runner-protocol`, `runner-link` and `runner-ws`.                                                                                                              |
| `runner/`   | What runs on an agent's machine: the agent runtime, the runner core and CLI, identity, the container entry point and the install scripts. Imports only `protocol/`.                              |
| `ee/`       | Reserved for source-available enterprise features. Empty today.                                                                                                                                  |
| `deploy/`   | Container images and the Kubernetes runbook.                                                                                                                                                     |
| `docs/`     | Design notes and the release checklist.                                                                                                                                                          |

Four of these packages are published to npm: `kramahq` (the command line, with the server and the web app inside), `@kramahq/sdk`, `@kramahq/contract` and `@kramahq/runner-cli`. The others are private: their code is bundled into `kramahq` and `@kramahq/runner-cli`.

The dependency rules between these zones are enforced by `pnpm lint`.

## Development

Requires Node 24 or newer and pnpm 10.

```
pnpm install
pnpm build && pnpm test && pnpm lint
```

### Tests

`pnpm test` is the development loop and is kept fast: it runs every package, but the slow tests are left out. These are the multi-step flows over real `git` processes, server restarts, real timers and child processes, and the repeats of a behaviour that a quicker test already covers. Each area keeps at least one quick test in the default run. The run uses as many workers as the machine has free memory for; set `TURBO_CONCURRENCY` (packages at once) and `VITEST_MAX_WORKERS` (workers in each) to choose yourself.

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

## Author

Krama is made by [Shashi Kanth G S](https://www.allsrc.dev/). Find me on [allsrc.dev](https://www.allsrc.dev/), [GitHub](https://github.com/shashikanth-gs), [LinkedIn](https://www.linkedin.com/in/shashikanthgs/).

## Licence

The core is licensed under [Apache-2.0](LICENSE). The `ee/` directory has its own, separate licence (see [`ee/LICENSE`](ee/LICENSE)).
