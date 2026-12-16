---
'@kramahq/contract': minor
'@kramahq/sdk': minor
---

Two routes for what each agent turn changed in its workspace: `GET /runs/{id}/changes` (the files that changed and how, per turn and step, with hash and size, and which went up as a hash only) and `GET /runs/{id}/changes/content/{sha256}` (the content or the diff, only what a change set of the run names).
