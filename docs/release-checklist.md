# Release checklist

Work through this before a release. Tick an item in the pull request or issue that tracks the release, not in this file.

## Before the release

- [ ] Every open pull request meant for the release is merged, and `main` is green.
- [ ] Run the `ci` workflow by hand with **full** ticked (every OS, Node 22 and 24, the slow tests, hosted Postgres). Fast CI on pull requests does not cover these.
- [ ] Rehearse: run the `release` workflow with **dry-run** on and read the result.
- [ ] The `release` workflow can open its version pull request (Settings, Actions, "Allow GitHub Actions to create and approve pull requests"). It once failed here for that reason.
- [ ] Generate the runner release signing key with `runner/runner-cli/scripts/release-sign.mjs keygen`, and commit the public key. Keep the private key in the release host's secrets, never in the repository.
- [ ] Try the git home against a real host once, by hand: [git-home-manual-test.md](git-home-manual-test.md). Delete the throwaway repository and tokens afterwards.
- [ ] Windows: the real-process orphan test (#77) is still skipped on Windows CI. Run it by hand on a Windows machine.

## The release

- [ ] Run the `release` workflow with dry-run off. Merge the version pull request it opens. Check the published packages and the tag.

## After the release

- [ ] Deprecate the old `@kramahq/agents` package on npm (#94). Do this only once `@kramahq/gateway` and `@kramahq/agent-runtime` are published, so the message points at packages that exist. It needs an npm login with publish rights on the `@kramahq` scope:

  ```sh
  npm deprecate @kramahq/agents "Split into @kramahq/gateway and @kramahq/agent-runtime. Use those instead."
  ```

  Check with `npm view @kramahq/agents deprecated`.

- [ ] Deploy the new image to the test environment and walk through the main flows once.
