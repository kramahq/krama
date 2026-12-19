---
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/runner-hub': minor
'@kramahq/server': minor
'@kramahq/ui': minor
'@kramahq/mock': minor
---

Runner API gaps the Machines pages found (#110). A machine can be renamed by its owner or an administrator (`PATCH /runners/{id}`, audited as `runner.renamed`; a revoked one keeps its name). An enrolment token nobody used can be revoked by an administrator (`POST /runner-enrolments/{id}/revoke`, state `revoked`, audited); a used one is refused with `409`, and a revoked token is never spent. `RunnerSummary.lastSeenAt` says when the service last heard from a machine: the record keeps it when its link goes quiet, so "Offline since" survives a server restart. For administrators a runner also shows `link` (state, session, when its runs stop waiting) and `runs` (the runs it holds agents of on this replica, with its lease on each). The web app has Rename on a machine, Revoke on an unused token, and these details under "Details". The mock serves both operations, and `POST /__mock/runners` takes any runner field to show a state.
