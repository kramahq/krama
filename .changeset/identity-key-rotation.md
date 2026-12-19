---
'@kramahq/store': minor
'@kramahq/server': minor
---

The identity key is checked at start, and can be rotated (issue #90). The database records the fingerprint of the key
its secrets are sealed with; a server holding another key (a replica that made its own `identity.key`, say) is refused
with what to do instead of starting and failing to read the others' secrets. Starting with the new key in
`KRAMA_IDENTITY_KEY` and the old one in `KRAMA_IDENTITY_KEY_PREVIOUS` seals every value again with the new key in one
transaction: provider credentials, sessions' ID tokens, sign-in attempts, the authorization server's artifacts and
signing keys, and each organisation's secrets and Vault token. `SecretBox` opens with previous keys; migration 0012
adds the rotation's row-level security exception. See docs/identity-key.md.
