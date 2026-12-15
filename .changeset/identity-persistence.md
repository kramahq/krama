---
'@kramahq/store': minor
'@kramahq/engine': minor
'@kramahq/server': minor
---

Identity lives in the database. People, organisation memberships, provider connections, sign-in sessions and sign-in attempts are stored by the store (migration `0005_identity`), so a restart keeps everyone signed in and several server replicas can share one database: a sign-in begun on one replica is finished on another, and signing out on one ends the session on all. The engine gains `SessionStorage` and `SignInAttemptStorage` ports with contract suites; the store adds `PgIdentityDirectory`, `PgSessionStorage` and `PgSignInAttemptStorage`, which the server uses by default, with `identity.json` synchronised in at start as a seed for self-hosted installs.

Every identity table is under forced row-level security. Connections, their email domains and memberships follow the organisation of the transaction like every tenant table; the lookups sign-in makes before it knows an organisation (connections by email domain, a person by issuer and subject, a session by the digest of its cookie) are narrow exceptions, each opened by a setting that names exactly what is looked up, and tested not to show another organisation's data. Provider credentials, ID tokens and sign-in attempts are stored encrypted with AES-256-GCM, bound to their row (`KRAMA_IDENTITY_KEY`, else a key made under the server's home; replicas must share it); credentials from the identity file are stored only as a reference to their environment variable or key file. Sessions and attempts are stored under the digest of their cookie value, the CSRF token is derived from the cookie rather than stored, and ended sessions and expired attempts are removed as they are found and every ten minutes.
