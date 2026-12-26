---
'kramahq': patch
---

Adding a pack or an agent from Git without naming a branch works: it takes the default branch of the repository. Before, it said that there is no branch called "HEAD". The server also starts with `--token` when the home folder does not exist yet.
