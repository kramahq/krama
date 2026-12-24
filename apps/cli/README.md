# kramahq

The Krama command line. `kramahq` starts the Krama server, starts runs of a pack, lists and answers the Inbox, checks a pack before you install it, and verifies an exported audit bundle without a server. It provides two commands with the same behaviour, `krama` and `kramahq`.

Krama is an open-source control plane that runs a team of coding agents you already have (Claude Code, Codex, GitHub Copilot, OpenCode, Antigravity) as one piece of work.

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Anyone who wants to try Krama or run it on one machine. This is the package to install first.

## Install and start

You need Node.js 24 or newer. A real run also needs a sign-in or an API key for the agents its pack uses. Krama fetches the tool that connects it to each agent by itself, the first time it is needed, so there is nothing else to install for Claude, Codex and GitHub Copilot; OpenCode needs its own server running, and Antigravity needs Python 3.10 or newer. The web app's System health page shows what this machine can run and what is missing. The [backend reference](https://github.com/kramahq/krama-docs/blob/main/docs/reference/backends/index.md) lists each one.

```sh
npx kramahq demo
npx kramahq pack validate ./my-pack
npx kramahq serve --pack ./my-pack
```

`demo` runs one run end to end on scripted agents in the terminal, with nothing to install or sign in to and nothing spent, so you can see what a run looks like first.

`serve` starts the server on `http://127.0.0.1:4747`, prints a sign-in link for the web app and keeps its data in `~/.krama`. The package carries the built web app, so no flag is needed to serve it; `--ui-dir <dir>` serves another build, and `--no-ui` serves none. In a second terminal, the other commands find that server on their own:

```sh
npx kramahq status
npx kramahq packs
npx kramahq run <pack id> --input "What to do" --watch
npx kramahq inbox
```

From a checkout, build once (`pnpm install && pnpm build`) and use `node apps/cli/dist/main.js` in place of `npx kramahq`.

`krama --help` lists every command: `serve`, `demo`, `status`, `packs`, `sandbox`, `run`, `runs`, `stop`, `pause`, `resume`, `inbox`, `decide`, `runner`, `pack validate` and `audit verify`. Exit codes: 0 ok, 1 failed, 2 usage error, 3 (`run --watch`) a run needs a decision. The [command line reference](https://github.com/kramahq/krama-docs/blob/main/docs/guides/cli.md) covers every flag.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/apps/cli)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).

## Author

Krama is made by [Shashi Kanth G S](https://www.allsrc.dev/). Find me on [allsrc.dev](https://www.allsrc.dev/), [GitHub](https://github.com/shashikanth-gs), [LinkedIn](https://www.linkedin.com/in/shashikanthgs/).
