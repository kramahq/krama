---
'kramahq': minor
---

Several servers can run without a shared disk. With `KRAMA_OBJECT_STORE` set, installed packs and agents, the git home, pins and preferences are kept in the database, and Studio packs and unpushed commits in object storage, so a server with an empty disk starts with all of them. With replicas, a change made on one server is now seen by the others at once, and two changes made at the same time no longer overwrite each other. Any server answers for an operation another one runs, and a request repeated with the same `Idempotency-Key` is done once whichever server gets it. If the server doing the work dies, the operation ends as failed, and the key is refused rather than the work done again. `--replicas` now needs `KRAMA_TOKEN` (or `--token`, or an existing token file). Existing files are not imported.
