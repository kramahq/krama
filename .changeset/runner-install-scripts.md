---
'@kramahq/runner-install': minor
'@kramahq/server': minor
---

Add the one-command runner installers: the server serves `GET /install.sh` and `GET /install.ps1` with its public URL written in (`--public-url`), downloading the runner from `--runner-release-url` (default: the project's releases), checking its SHA-256 and installing it in the user's own folder without administrator rights.
