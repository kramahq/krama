---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Workspace changes in the runner protocol, behind the feature `workspace.changes`: a runner event of the same name that says what one agent turn changed in its workspace, a runner-only `changes` endpoint that takes the bodies by hash (idempotent), and the upload notice (what is uploaded and what never is) as one source of text for the attach page and the runner's connect flow. Additive: a runner and a control plane that do not know the feature carry on as before.
