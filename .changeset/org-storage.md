---
'@kramahq/engine': minor
'@kramahq/artifacts-fs': minor
'@kramahq/git': minor
'@kramahq/server': minor
---

Per-organisation storage outside the database. Artifact bytes, audit and transcript blobs, installed packs, the agent pool and git mirrors and checkouts each live under `<home>/orgs/<orgId>/` (`artifacts`, `audit-blobs`, `packs`, `agent-pool`, `sources`), so identical content in two organisations is two files and a mirror is never shared (a private repository one organisation can fetch is never served to another). The transcript recorder is one per organisation, writing to that organisation's ledger and blobs. `FsArtifactRoot`, `FsAuditBlobsRoot`, `OrgSources`, `OrgTranscripts` and `perOrg` are the roots; the server drops its `singleOrg` wrappers, so `portsForOrg` works for any organisation it knows (`krama.orgs`) and answers `org_unavailable` for any other without making a directory for it. Packs and agent definitions that ship with the build stay shared and read-only. What an older server kept at `<home>/artifacts`, `audit-blobs`, `packs`, `agent-pool` and `sources` moves into `org_local`'s place at start-up (a rename, safe to run twice, with git work-tree links rewritten). The isolation contract suites now cover blobs, transcript and packs.
