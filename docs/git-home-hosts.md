# Connecting the git home to a git host

The git home ([agent-home-design.md](agent-home-design.md)) keeps what people make in the app in a repository an
administrator names under **Settings, Git home**. This page says what to set up on each kind of host. In every case:

- The address is `https://...` or an ssh address. It never holds a user name, a token or a `?query`. Krama refuses an
  address that does.
- An https repository names a **secret** of the organisation (added under **Credentials** first). The repository holds
  the secret's _name_, never its value.
- An ssh repository uses the key of the machine Krama runs on. It names no secret.
- The token or key needs read and write access to that one repository and nothing more. Krama pushes ordinary,
  fast-forward pushes and never forces one, so a token that is not allowed to force-push is fine. A protected branch
  that refuses direct pushes refuses Krama too: use a branch of its own (for example `krama`) and merge from there.

## What Krama sends over https

The secret's value becomes one `Authorization` header for that repository's address only. git gets it in the
environment of the one command (`GIT_CONFIG_COUNT`, `http.<address>.extraHeader`). It is written to no file, no address
and no argument.

| The secret's value  | What is sent                                          |
| ------------------- | ----------------------------------------------------- |
| `<token>`           | `Authorization: Basic base64(x-access-token:<token>)` |
| `<user>:<password>` | `Authorization: Basic base64(<user>:<password>)`      |
| `Bearer <token>`    | `Authorization: Bearer <token>`                       |

curl, which git uses, does not send the header on when the host redirects to another host or port. If the address
moved, put the new address in the settings.

## GitHub

- **Fine-grained personal access token** (recommended): limit it to the one repository, with **Contents: Read and
  write** (and **Metadata: Read**, which GitHub adds). Store `<your-github-username>:<token>` as the secret.
- **GitHub App installation token**: store the token alone. GitHub documents the `x-access-token` user name for it,
  which is what Krama sends. An installation token lasts one hour, so it has to be refreshed in the secret store.
- A token stored alone (a classic `ghp_...` or a fine-grained `github_pat_...`) is sent with the user name
  `x-access-token`. That is widely used, but GitHub's docs only show it for installation tokens; for a personal token
  they show your user name. Prefer `<username>:<token>`; the [manual test](git-home-manual-test.md) checks both.
- ssh: add a deploy key with write access to the repository, and use `git@github.com:<owner>/<repo>.git`.

## GitLab

- **Project access token** or **personal access token** with the `write_repository` scope (a project token at the
  Developer role or higher). GitLab accepts any non-empty user name with such a token. Store `oauth2:<token>` or
  `<username>:<token>`.
- **OAuth token**: store `oauth2:<token>`.
- **Deploy token** with `write_repository`: store `<deploy-token-username>:<token>`.
- ssh: a deploy key with write access, `git@gitlab.com:<group>/<project>.git`.

## Bitbucket Cloud

- **Repository, project or workspace access token** with `repository:write`: store `x-token-auth:<token>`.
- **API token** (which replaces app passwords): store `<bitbucket-username>:<token>`, or
  `x-bitbucket-api-token-auth:<token>`. The user name is the Bitbucket user name shown in your account settings, not
  the email address.
- ssh: an access key on the repository with write access, `git@bitbucket.org:<workspace>/<repo>.git`.

## Azure DevOps

- **Personal access token** with **Code: Read & write**: store `<anything>:<token>` (any user name).
- **Microsoft Entra token**: store `Bearer <token>`. These are short-lived and have to be refreshed in the secret
  store.

## Self-hosted (Gitea, Forgejo, GitLab, Bitbucket Data Center, plain git over https)

- Most take a user name and a token as Basic auth: store `<username>:<token>`. A server that takes a bearer token: store
  `Bearer <token>`.
- A server with a certificate from a private authority: the machine Krama runs on must trust it. On Linux, add the
  authority to the system's store, or set `http.sslCAInfo` (or `GIT_SSL_CAINFO`) for the user Krama runs as. On
  Windows, Git for Windows usually uses the Windows certificate store (`http.sslBackend=schannel`): add the authority
  there, or set `http.sslBackend=openssl` with `http.sslCAInfo`. Never turn certificate checks off.
- The address must be allowed by the instance's list of allowed sources, if it has one.

## ssh, on any host

Krama uses the ssh key and `known_hosts` of the user it runs as, and never asks a question:

1. Make a key for Krama only, with no passphrase (Krama cannot type one): `ssh-keygen -t ed25519 -N "" -f
~/.ssh/krama_git`. Add the public half to the repository as a deploy key with write access.
2. Put the host's key in `~/.ssh/known_hosts`, checked against the fingerprints the host publishes:
   `ssh-keyscan github.com >> ~/.ssh/known_hosts`, then compare `ssh-keygen -lf ~/.ssh/known_hosts` with the host's
   published list. Without this every push fails with "the ssh host key of the remote is not known".
3. Tell git which key to use, in the configuration of the user Krama runs as:
   `git config --global core.sshCommand "ssh -i ~/.ssh/krama_git -o IdentitiesOnly=yes -o BatchMode=yes"`.
   Krama uses that command as it is; keep `BatchMode=yes` in it so a missing key fails instead of waiting. With no
   `core.sshCommand` and no `GIT_SSH_COMMAND`, Krama runs `ssh -o BatchMode=yes` with the user's default keys.
4. Use an address such as `git@host:owner/repo.git` or `ssh://git@host:2222/owner/repo.git`.

In a container, mount the key and the `known_hosts` file read-only and set `GIT_SSH_COMMAND` the same way.

## What a failed push says

| Problem                                   | What the push state says                                               |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| Wrong, expired or missing token           | The remote did not accept the credential, or none was given.           |
| Unknown or changed ssh host key           | The ssh host key of the remote is not known ... add it to known_hosts. |
| Wrong address, or the host is unreachable | The repository was not found at that address, or cannot be reached.    |
| Someone changed the same file             | The remote has changes to the same files ... Nothing was overwritten.  |
| Branch protection, a hook                 | The remote refused the push. Nothing was forced.                       |
| No answer within the deadline (45 s)      | The remote took too long to answer. Try again.                         |

In every case the commit stays on the instance and the push can be tried again.

## How this was checked

`apps/server/test/git-remotes.test.ts` (run with `KRAMA_SLOW_TESTS=1`) runs the git home and the installed sources
against an https remote on the machine (`git http-backend` behind an https server that answers 401 to a wrong
credential and checks each host's form above) and a throwaway `sshd`. No real host is used: the
[manual test](git-home-manual-test.md) is the check against GitHub itself.
