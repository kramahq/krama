---
'@kramahq/engine': minor
---

Add `checkCredentialPlacement` and `assertCredentialPlacement`: the pure placement rule that refuses to start an agent on a hosted runner when its credential mode is `subscriptionLogin` (stated, or the backend's default), or when its backend declares no modes. The refusal names the agent and what to configure instead; a new `credential_not_allowed` domain error carries it.
