# Release checklist

Work through this before a release. Tick an item in the pull request or issue that tracks the release, not in this file.

Four packages are published to npm: `kramahq` (`apps/cli`), `@kramahq/sdk` (`packages/sdk`), `@kramahq/contract`
(`packages/contract`) and `@kramahq/runner-cli` (`runner/runner-cli`). Every other workspace package is private: its code is
bundled into `kramahq` and `@kramahq/runner-cli` by `scripts/bundle-package.mjs` when they build, and the published
`package.json` (with `publishConfig`) points at that `bundle/` folder. A changeset names only these four (`pnpm lint` checks it):
a change to a private package is a change to the published package that carries it.

## A test version, without a release

To try `main` from npm, push a tag for a test version:

```sh
git tag v0.2.0-beta.1 origin/main
git push origin v0.2.0-beta.1
```

The `release` workflow builds that commit, runs the quick tests and publishes the four packages, all at the tag's version, under
npm's `next` tag. `npx kramahq@next serve` runs it; `npx kramahq` still gives the last full release. The slow tests do not run,
and nothing is committed. For the next try, use the next number (`v0.2.0-beta.2`): npm never takes the same version twice.

## Before the release

- [ ] Every open pull request meant for the release is merged, and `main` is green.
- [ ] Run the `ci` workflow by hand with **full** ticked (Linux and Windows on Node 24, the slow tests, hosted Postgres). Fast CI on pull requests does not cover these.
- [ ] On a Mac with Node 24, run `pnpm install`, `pnpm build` and `KRAMA_SLOW_TESTS=1 pnpm test`, then start Krama and do one run. CI does not test macOS for now.
- [ ] Each of the four packages has the release workflow registered as a trusted publisher on npmjs.com (the shared release workflow publishes with provenance and no long-lived token): `kramahq`, `@kramahq/sdk`, `@kramahq/contract` and `@kramahq/runner-cli`, four trusted publishers in all. Private packages are not published.
- [ ] Pack the four and try them away from the checkout: `pnpm build`, then `pnpm pack` in each of the four folders, install only those tarballs into an empty folder (npm `overrides` pointing the `@kramahq` names at the tarballs), and run `krama --help`, `krama demo --yes`, `krama serve` (the web app, `/api/v1/health`) and `krama-runner --help`.
- [ ] Merge the "packages are on npm" pull requests (this repository first, because each package's README is published with it; then krama-docs, krama-packs and the organisation profile after the publish).
- [ ] Rehearse: run the `release` workflow with **dry-run** on and read the result.
- [ ] The `release` workflow can open its version pull request (Settings, Actions, "Allow GitHub Actions to create and approve pull requests"). It once failed here for that reason.
- [ ] Generate the runner release signing key with `runner/runner-cli/scripts/release-sign.mjs keygen`, and commit the public key. Keep the private key in the release host's secrets, never in the repository.
- [ ] Try the git home against a real host once, by hand: [git-home-manual-test.md](git-home-manual-test.md). Delete the throwaway repository and tokens afterwards.
- [ ] Windows: the real-process orphan test (#77) is still skipped on Windows CI. Run it by hand on a Windows machine.

## The release

- [ ] Run the `release` workflow with dry-run off. Merge the version pull request it opens. Check the four published packages and the tag. `npm view <name> dependencies` lists no private `@kramahq` package.

## After the release

- [ ] Deploy the new image to the test environment and walk through the main flows once.
