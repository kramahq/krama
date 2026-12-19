---
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/server': patch
---

A request made with a session cookie reads its session, the person and their memberships in one database transaction
instead of three: 5 round trips instead of 12 on Postgres (issue #91). `SessionStorage` gains an optional
`useWithPerson`, which the database storage implements; memberships are still read on every request, so a revoked role
counts at once. A test counts the round trips of the hot paths (docs/database-round-trips.md).
