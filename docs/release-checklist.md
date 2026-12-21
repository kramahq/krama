# Release checklist

Work through this before a release. Tick an item in the pull request or issue that tracks the release, not in this file.

## Before the release

- [ ] Every open pull request meant for the release is merged, and `main` is green.
- [ ] Run the `ci` workflow by hand with **full** ticked (Linux, macOS and Windows on Node 24, the slow tests, hosted Postgres). Fast CI on pull requests does not cover these.
- [ ] Each package that will be published has the release workflow registered as a trusted publisher on npmjs.com (the shared release workflow publishes with provenance and no long-lived token). Private packages are not published.
- [ ] `grep -rn NPM-PLACEHOLDER .` finds every statement that is only true once the packages are on npm. After the first release, remove each note and its comment line, and check that the command beneath it works.
- [ ] Rehearse: run the `release` workflow with **dry-run** on and read the result.
- [ ] The `release` workflow can open its version pull request (Settings, Actions, "Allow GitHub Actions to create and approve pull requests"). It once failed here for that reason.
- [ ] Generate the runner release signing key with `runner/runner-cli/scripts/release-sign.mjs keygen`, and commit the public key. Keep the private key in the release host's secrets, never in the repository.
- [ ] Try the git home against a real host once, by hand: [git-home-manual-test.md](git-home-manual-test.md). Delete the throwaway repository and tokens afterwards.
- [ ] Windows: the real-process orphan test (#77) is still skipped on Windows CI. Run it by hand on a Windows machine.

## The release

- [ ] Run the `release` workflow with dry-run off. Merge the version pull request it opens. Check the published packages and the tag.

## After the release

- [ ] Deprecate the old `@kramahq/agents` package on npm (#94), but only if it was ever published. `npm view @kramahq/agents` answered 404 when this was checked (nothing to deprecate); if it ever answers with a version, do this once `@kramahq/gateway` and `@kramahq/agent-runtime` are published, so the message points at packages that exist. It needs an npm login with publish rights on the `@kramahq` scope:

  ```sh
  npm deprecate @kramahq/agents "Split into @kramahq/gateway and @kramahq/agent-runtime. Use those instead."
  ```

  Check with `npm view @kramahq/agents deprecated`.

- [ ] Deploy the new image to the test environment and walk through the main flows once.
