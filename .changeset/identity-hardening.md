---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/server': minor
'@kramahq/sdk': minor
---

Sign-in hardening. A sign-in whose provider does not send `email_verified` is refused (`email_verification_unknown`) unless the connection opts in with the new `trustUnverifiedEmail` setting (default `false`, in the API and the identity file); an address marked unverified is always refused. Every call Krama makes to an identity provider (Discovery, JWKS, token, UserInfo) goes through an address guard that refuses private, loopback, link-local, multicast, reserved and cloud-metadata addresses in IPv4 and IPv6 (including IPv4 carried in IPv6), for literal addresses and for every address a name resolves to, and never follows a redirect; loopback is allowed only when the server itself runs on loopback. An issuer at such a literal address is refused when a connection is saved.
