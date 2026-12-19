---
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/server': minor
'kramahq': minor
---

Audit records can leave the instance and still be checked (#60). When a run ends its transcript is sealed: the position and hash it ended at go on the control chain (`transcript.sealed`), and `GET /runs/{id}/transcript/verify` checks the seal, so a transcript cut short at the end fails with `seal_mismatch` even when its stored head was moved back too. `GET /runs/{id}/transcript/export` and `GET /audit/export?from&to` give a gzipped bundle (`manifest.json`, the records in order as NDJSON, `blobs/<sha256>`). `POST /audit/verify` checks a bundle against itself and against this server; `krama audit verify <file>` checks one offline and names the record where it breaks.
