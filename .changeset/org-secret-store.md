---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/sdk': minor
'@kramahq/server': minor
---

Each organisation has its own secret store (M13.4c). Named secrets (API keys, cloud credentials, other values) are sealed with AES-256-GCM under a key derived for the organisation from the deployment key, bound to the organisation and the secret's name, and kept apart by forced row-level security. An organisation can instead keep values in HashiCorp Vault (KV v2, reached through the same egress guard as identity providers). The hub's secret broker reads this store for every organisation, so hosted agents get the organisation's own credentials; the built-in organisation still resolves from the environment first and may use the store too. Each use sets "last used" and is recorded on the control chain by name, never by value.

New routes: list and read names (operators), add, replace, delete and check a secret and choose where secrets are kept (administrators). Values are write-only and never appear in an answer. The web app gains Settings, Credentials: a short list and one form to add a key for end users, with variable names, who set what and where values are kept behind Details for administrators.
