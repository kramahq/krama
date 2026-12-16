---
'@kramahq/server': minor
'@kramahq/runner-cli': patch
---

The server records the workspace changes a runner uploads after each agent turn: bodies by hash in the audit blob store of the runner's organisation, and each turn as a `workspace.changes` record in the run's transcript, tied to the step that sent the message. The runs API reads them back (`/runs/{id}/changes`). The attach approval page and the runner's connect command say what is uploaded (transcript, tool calls, usage, workspace changes up to the size limit) and what never is (secret values, CLI logins, files outside the workspace) from one text in the protocol package.
