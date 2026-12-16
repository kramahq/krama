---
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/runner-hub': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/server': minor
---

Several control-plane replicas on one Postgres database. A run is driven by one replica at a time (a lease row with an expiry and a fencing token); a replica that dies or shuts down hands its runs to the others, which recover them as after a crash. Runners may connect to any replica: the others see them, send them control requests and A2A streams, hear their events, and serve an agent's call for a run they drive; revoking a runner ends its link everywhere. Event streams on any replica see events appended by any other. Replicas talk through a small `ReplicaBus` port, on Postgres `LISTEN/NOTIFY` first (the embedded database's own notifications in tests). Start with `--replicas` (`KRAMA_REPLICAS=1`) and a database URL; a local install is unchanged. The server answers `/healthz` and `/readyz`, and the Helm chart takes `replicaCount` above 1 with probes, a rolling update and a PodDisruptionBudget.
