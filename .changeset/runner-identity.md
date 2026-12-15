---
'@kramahq/runner-identity': minor
'@kramahq/runner-protocol': minor
---

Runner identity client library (ADR-0038): a device key (Ed25519), a key store interface with an owner-only file store, attach through the browser (loopback redirect, RFC 8252), a device code (RFC 8628) or a one-time enrolment token, registration of the public key, `private_key_jwt` and DPoP-bound short-lived access tokens, renewal and key rotation. `@kramahq/runner-protocol` gains the attach constants, the authorization server's paths and the registration messages both ends share.
