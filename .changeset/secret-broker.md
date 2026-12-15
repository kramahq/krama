---
'@kramahq/runner-hub': minor
'@kramahq/runner-core': minor
---

Add the secret broker. `SecretBroker` answers a runner's `secret.request` for the references one spawn named, scoped to the organisation, run and agent the hub recorded, with values only for hosted runners; each value is masked on the server before it is handed over. `RemoteAgentRuntime` applies the credential placement rule before it sends a spawn. In the runner, `LinkedRunner` resolves references locally unless it is hosted (then it asks the broker for one spawn at a time and forgets the values), keeps a masking set of every secret value it held and applies it to everything it publishes, and `LocalSecretSource` resolves references from the environment or a directory of files.
