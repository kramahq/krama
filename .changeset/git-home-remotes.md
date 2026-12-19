---
'@kramahq/server': patch
---

The git home over real https and ssh remotes. An ssh command the operator configured with `core.sshCommand` (for a key
of Krama's own, or a `known_hosts` file) is now used for the git home's fetch and push, as installed sources and the
authored push already did; before, the git home replaced it with a plain `ssh -o BatchMode=yes`. A push now has one
deadline (45 s) for all its network steps, because it answers an HTTP request; before, each step had 45 s of its own.
A credential stored as `Bearer <token>` is sent as a bearer token (Azure DevOps with a Microsoft Entra token). The
password part of a `user:password` credential is masked and scrubbed on its own as well. Configuration the operator
passes to git in the environment (`GIT_CONFIG_COUNT`) is kept instead of being replaced by the credential header. An
ssh host whose key is not known says so, and what to do. What to store for GitHub, GitLab, Bitbucket, Azure DevOps,
self-hosted hosts and ssh is in `docs/git-home-hosts.md`.
