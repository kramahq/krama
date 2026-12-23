# @kramahq/object-store

Object storage for Krama: run artifacts, audit blobs, the snapshots of waiting runs and the git repositories people make in the app, in Amazon S3, an S3-compatible store (Cloudflare R2, SeaweedFS) or Azure Blob Storage. It implements the same storage ports of [`@kramahq/engine`](https://github.com/kramahq/krama/tree/main/packages/engine) as [`@kramahq/artifacts-fs`](https://github.com/kramahq/krama/tree/main/packages/artifacts-fs).

> Krama is in early alpha. This package is pre-1.0 and its API can change in any release.

## Who it is for

Contributors, and developers who embed the control plane. The server uses it when `KRAMA_OBJECT_STORE` is set.

## Install

This package is private: it is not published to npm on its own. Its code ships inside [`kramahq`](https://github.com/kramahq/krama/tree/main/apps/cli).

To work on it, clone the repository and build it: `git clone https://github.com/kramahq/krama.git && cd krama && pnpm install && pnpm build`.

## Settings

| Variable                        | Meaning                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `KRAMA_OBJECT_STORE`            | `s3` or `azure`. Unset: files stay on disk                                             |
| `KRAMA_OBJECT_STORE_PREFIX`     | Put in front of every key, such as `krama/production`                                  |
| `KRAMA_S3_BUCKET`               | The bucket. It must exist                                                              |
| `KRAMA_S3_REGION`               | The region (or `AWS_REGION`). Needed on AWS                                            |
| `KRAMA_S3_ENDPOINT`             | The address of an S3-compatible store                                                  |
| `KRAMA_S3_FORCE_PATH_STYLE`     | `true` for a store that does not serve each bucket under its own host name             |
| `KRAMA_AZURE_CONTAINER`         | The container. It must exist                                                           |
| `KRAMA_AZURE_ACCOUNT_URL`       | `https://<account>.blob.core.windows.net`, signed in with workload or managed identity |
| `KRAMA_AZURE_CONNECTION_STRING` | Used instead of the account URL. It holds a key                                        |

S3 credentials come from the usual AWS places: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, workload identity, or an instance role.

The server checks at start that it can write, read, list and delete, and does not start if it cannot. Files already in the data folder are not copied: choose before you start using it.

## Servers without a disk that lasts

With object storage on, the server's data folder is a cache: installed packs and agents, settings and preferences are in the database, and Studio packs and the clones of the git home are stored here as git bundles, one after each change. Several servers can then run with no shared disk, and a server that starts with an empty one loses nothing. Give every server the same `KRAMA_DATABASE_URL`, `KRAMA_IDENTITY_KEY` and `KRAMA_TOKEN`: without them each makes its own in its data folder. Work in progress of an agent that runs inside the server process is still only on its disk.

A pack or agent installed from git is fetched again from its remote, at the commit it was installed at. If that remote is gone, the server says so and the pack cannot run until it is back.

## Test

`pnpm test` runs the suite in memory. It also runs against real servers when `KRAMA_TEST_S3_ENDPOINT` or `KRAMA_TEST_AZURE_CONNECTION_STRING` is set; the `object-store` job in CI does both.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/object-store)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
