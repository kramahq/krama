---
'@kramahq/runner-core': minor
'@kramahq/runner-protocol': minor
---

A runner on a person's machine has a local policy file (`runner.yaml`) that the control plane cannot read into a different value or change, and runs a bundle only after its digest was approved on the machine or its source is trusted in the policy. An unapproved spawn is held and answered `consent_required` with a short code and what the bundle asks for; approving on the machine (in any process) tells the control plane with `consent.updated`. Runs nobody started at the machine are refused unless the policy accepts them, and then only for approved digests. `LocalTrust` gives the `krama runner` commands the policy, the pending requests, approve and deny, and plain or full summaries.
