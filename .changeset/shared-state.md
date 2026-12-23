---
'kramahq': minor
---

Several servers can run without a shared disk. With `KRAMA_OBJECT_STORE` set, installed packs and agents, the git home, pins and preferences are kept in the database, and Studio packs and unpushed commits in object storage, so a server with an empty disk starts with all of them. With replicas, a change made on one server is now seen by the others at once, and two changes made at the same time no longer overwrite each other. `--replicas` now needs `KRAMA_TOKEN` (or `--token`, or an existing token file). Existing files are not imported.
