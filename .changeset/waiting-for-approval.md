---
'@kramahq/runner-hub': minor
'@kramahq/engine': minor
'@kramahq/contract': minor
'@kramahq/sdk': minor
---

A run whose agent waits for its owner to approve it on the runner's machine says so. The hub's runtime tells the run (`onConsent`, `runConsentOf`), waits for the runner's `consent.updated` and starts the agent when the person approves, or fails with a plain sentence if they decline or nobody answers. A spawn for a run nobody started at the machine is marked `unattended`. `Run.consent` carries the short code, the agent's name and, for administrators, the digest, source and what it asks for; the run page shows "Waiting for your approval on <machine>: run `krama runner approve 7KQ-2PD`".
