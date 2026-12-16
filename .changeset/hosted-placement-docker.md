---
'@kramahq/server': minor
---

Runs of chosen packs can run in sandboxes. `--provisioner docker` (`KRAMA_PROVISIONER`) with `--runner-image`, `--hosted-packs` and the engine address gives each such run a sandbox container through the Docker provisioner, started before the run's first agent is placed and removed when the run ends or the server stops; orphans of an earlier server are removed at start. Local installs keep the in-process runner by default.
