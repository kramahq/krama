# Git home: a manual test against GitHub

The automated tests (`KRAMA_SLOW_TESTS=1`, `apps/server/test/git-remotes.test.ts`) push over real https and ssh, but
to servers on the test machine. This procedure checks the same against GitHub itself, with a throwaway repository and
a token that can reach only that repository. It takes about 20 minutes. Write down what each step showed.

Needed: a GitHub account, a Krama instance you administer (a local `pnpm demo` or a lab instance), and a shell on the
machine Krama runs on.

## 1. A throwaway repository and a token for it alone

1. On GitHub, create a **private** repository, for example `<you>/krama-home-test`, with a README (so `main` exists).
2. Create a **fine-grained personal access token**: _Settings, Developer settings, Fine-grained tokens_. Repository
   access: **Only select repositories**, that one repository. Permissions: **Contents: Read and write**. Expiry: 1 day.
3. Create a second token the same way but with **Contents: Read-only**. It is for the "may not write" check.

## 2. Name the repository in Krama (https)

1. Under **Credentials**, add a secret `github-home` with the value `<your-github-username>:<token>`.
2. Under **Settings, Git home**, add a repository `main`, address `https://github.com/<you>/krama-home-test.git`,
   branch `main`, secret `github-home`.
   - Check: the address with a token in it (`https://x:y@github.com/...`) is refused.
   - Also try the secret as the token alone (no user name): Krama sends it as `x-access-token:<token>`. Note
     whether GitHub accepts a personal token that way.
3. In the app, make an agent independent, or create a pack, so that something is kept in the git home.
   - Check: the answer says **committed**, then **pushed**.
   - Check on GitHub: a commit by your name, touching only `agents/<name>/<backend>/` (or `packs/<name>/`), on top of
     the README commit (the README is still there: nothing was overwritten).

## 3. Failure paths

Do each, then check that **Settings, Git home** shows `push_failed` with the words in brackets, that the commit is
still counted as not pushed, and that **Push** works again once the cause is gone.

1. **Wrong token**: change the secret's value to `<username>:not-a-token`, make another change in the app.
   ("The remote did not accept the credential".) Put the right value back, press **Push**: `pushed`.
2. **May not write**: set the secret to the read-only token. ("did not accept the credential" or "refused".)
   Put the read-and-write token back.
3. **Someone else pushed**: on GitHub, edit `README.md` and commit. Make a change in the app.
   Expected: `pushed`. Krama fetched before committing, so its commit sits on top of yours; your README edit is still
   there.
4. **Both sides changed while the remote could not be reached**: set the secret to a wrong value and make a change to
   an agent in the app (`push_failed`, the commit is kept). On GitHub, edit `README.md`. Put the right value back and
   press **Push**: `pushed`, with a merge commit joining both. Then repeat, but this time on GitHub edit the same
   agent's `config.json`: ("The remote has changes to the same files ... Nothing was overwritten."), and GitHub's file
   is as you left it. Undo your GitHub edit there and press **Push**: `pushed`.
5. **Protected branch**: under the repository's _Settings, Branches_, add a rule for `main` that requires a pull
   request. Make a change in the app. ("The remote refused the push. Nothing was forced.") Remove the rule, push.
6. **Wrong address**: change the address to `https://github.com/<you>/no-such-repo.git`. ("not found at that
   address".) Put it back. Krama refuses to change the address while commits are not pushed; push first.

## 4. The credential is nowhere

On the machine Krama runs on, with `<token>` being the token's text and `<home>` Krama's data directory:

```sh
grep -rF "<token>" <home> && echo "FOUND: a leak" || echo "not found"
printf '%s' "<username>:<token>" | base64   # then grep -rF for that text too
grep -rF "<token>" <krama log files>
ps -eww -o args | grep -F "<token>"        # during a push; expect nothing
```

Also look at `<home>/orgs/<org>/git-home/repos/*/.git/config`: the remote URL has no user name or token, and there is
no `extraHeader`. In the audit log the `git_home.pushed` and `git_home.push_failed` entries name the secret, never its
value.

## 5. ssh

1. On the machine Krama runs on, as the user Krama runs as:
   `ssh-keygen -t ed25519 -N "" -C krama-home-test -f ~/.ssh/krama_home_test`.
2. On GitHub, add `~/.ssh/krama_home_test.pub` under the repository's _Settings, Deploy keys_, with **Allow write
   access**.
3. Leave `known_hosts` without GitHub's key first. Set
   `git config --global core.sshCommand "ssh -i ~/.ssh/krama_home_test -o IdentitiesOnly=yes -o BatchMode=yes"`.
4. In **Settings, Git home**, change the address to `git@github.com:<you>/krama-home-test.git` with no secret, and make
   a change in the app. ("The ssh host key of the remote is not known".)
5. `ssh-keyscan github.com >> ~/.ssh/known_hosts`, and check `ssh-keygen -lf ~/.ssh/known_hosts` against
   [GitHub's published fingerprints](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
   Press **Push**: `pushed`.
6. Remove the deploy key on GitHub and make a change: ("did not accept the credential").

## 6. Installed sources over https and ssh (issue #64)

Installed sources use the git credentials of the machine Krama runs on (a credential helper, or the ssh key above), not
an organisation secret. For a private repository over https, store a read-only token in the user's credential helper
first, for example `git credential-store` or `gh auth setup-git`.

1. Install a pack from the repository by tag: tag a commit `v1` on GitHub, install `...krama-home-test.git@v1`.
2. Move the tag on GitHub (delete it and tag another commit `v1`), then update the pack: Krama refuses the moved tag.
3. With `requireSigned` on, install from a commit signed with a key you trust (`git config gpg.format ssh`,
   `gpg.ssh.allowedSignersFile` on the Krama machine listing your signing key): accepted. An unsigned commit is
   refused.

## 7. Clean up

Delete both tokens, the deploy key and the repository on GitHub, the `github-home` secret, the git home repository in
Krama, `~/.ssh/krama_home_test*`, and the `core.sshCommand` setting.
