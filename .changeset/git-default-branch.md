---
'kramahq': patch
---

Adding a pack or an agent from Git without naming a branch works: it takes the default branch of the repository. Before, it said that there is no branch called "HEAD". The server also starts with `--token` when the home folder does not exist yet.

When a pack has a secret, such as a GitHub token, written into an agent's settings, the list of what the pack asks for no longer repeats it.
