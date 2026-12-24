# @kramahq/runner-cli

The Krama runner command line, `krama-runner`. It attaches this computer to a Krama server through your browser, runs the runner whenever you sign in, and shows what is waiting for your approval on this computer. The same commands are available as `krama runner` in [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

People who want the agents of a Krama server to run on their own computer, with their own sign-ins.

## Use

```sh
npm i -g @kramahq/runner-cli
krama-runner connect --server https://krama.example.com
krama-runner status
```

The commands are `connect`, `status`, `start`, `pending`, `approve`, `deny`, `logout` and `uninstall`. `krama-runner <command> --help` lists the options of each: for example `--device` signs in with a code on a computer with no browser, and `--enroll <token>` attaches an unattended computer. `pending` lists what waits for your approval on this computer, and `approve` or `deny` answers it.

The package also provides `krama-launcher`.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/runner/runner-cli)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).

## Author

Krama is made by [Shashi Kanth G S](https://www.allsrc.dev/). Find me on [allsrc.dev](https://www.allsrc.dev/), [GitHub](https://github.com/shashikanth-gs), [LinkedIn](https://www.linkedin.com/in/shashikanthgs/).
