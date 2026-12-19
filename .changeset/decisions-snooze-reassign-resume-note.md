---
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/engine': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/server': minor
'@kramahq/mock': minor
'@kramahq/ui': minor
---

A decision can be snoozed and handed on, and a run can be resumed with a note (#23). `POST /decisions/{id}/defer` keeps a pending decision out of the default inbox view until a time (in the future, before its deadline, at most 30 days ahead); it stays answerable and the run keeps waiting. `POST /decisions/{id}/reassign` replaces who may answer it and notifies them (`decision.reassigned`); an approver may hand on only a decision that is theirs, an operator any. `GET /decisions?deferred=false|true` filters snoozed ones. `POST /runs/{id}/resume` now passes its `context` to the orchestrator as a note and records it in the run transcript. All three are on the control audit chain. The inbox has a Snooze menu and a "Snoozed" list, "Hand to someone else" is under "More options", and a run can be resumed with a note.
