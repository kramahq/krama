---
'@kramahq/store': minor
---

Migration 0006: `runner_records`, `runner_enrolments` and `runner_settings` (tenant tables) and `oauth_artifacts` and `oauth_signing_keys` (the authorization server's own storage, sealed), all under forced row-level security with narrow named lookups.
