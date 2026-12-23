# @kramahq/object-store

Object storage for Krama: run artifacts, audit blobs and the snapshots of waiting runs in Amazon S3, an S3-compatible store (Cloudflare R2, SeaweedFS) or Azure Blob Storage. It implements the same storage ports of [`@kramahq/engine`](https://github.com/kramahq/krama/tree/main/packages/engine) as [`@kramahq/artifacts-fs`](https://github.com/kramahq/krama/tree/main/packages/artifacts-fs).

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

The server checks at start that it can write, read, list and delete, and does not start if it cannot. The first start with object storage copies what is in the data folder and leaves the files there.

## Test

`pnpm test` runs the suite in memory. It also runs against real servers when `KRAMA_TEST_S3_ENDPOINT` or `KRAMA_TEST_AZURE_CONNECTION_STRING` is set; the `object-store` job in CI does both.

## Links

- [Source in the Krama repository](https://github.com/kramahq/krama/tree/main/packages/object-store)
- [Documentation](https://github.com/kramahq/krama-docs)
- [Report a problem](https://github.com/kramahq/krama/issues)

Part of [Krama](https://github.com/kramahq/krama), an open-source control plane for coding agents. Licensed under [Apache-2.0](https://github.com/kramahq/krama/blob/main/LICENSE).
