# Database round trips per request

Issue #91. On a hosted Postgres every statement is a network round trip, and so are each transaction's `begin` and
`commit`. PGlite runs inside the process, so timing it says little about hosted cost. The useful measure is the
**count**. `packages/store/test/round-trips.test.ts` counts round trips the way a Postgres server sees them, using the
`openCounted` helper in `packages/store/test/fast-pglite.ts`, and pins the numbers below so a regression shows up as
a failing test.

## Measured (GET requests on a fresh database)

| Request                                               | Before | Now |
| ----------------------------------------------------- | -----: | --: |
| Bearer token, list route (`/runs`, `/decisions`, ...) |      4 |   4 |
| Session cookie, authenticating alone (`/me`)          |     12 |   5 |
| Session cookie, list route (`/runs`)                  |     16 |   9 |
| One organisation-scoped repository call               |      4 |   4 |

## What changed: the session lookup

A request carrying a session cookie used to make three transactions: the session (`app.session_key`), then the person
(`app.user_id`), then their memberships (`app.user_id`). Each paid `begin`, `set_config` and `commit` around its query.

`PgSessionStorage.useWithPerson` now does all of it in **one transaction**:

1. `begin`
2. `set_config('app.session_key', ...)`
3. The session row. The same `select` calls `set_config('app.user_id', <the row's user>, true)`, so the person is named
   for the rest of this transaction only, just as `getUser` and `memberships` would name them.
4. The person joined to their memberships.
5. `commit`

A use that moves `lastSeenAt` adds one `update`.

Row-level security is unchanged. Each statement sees only what its `app.*` settings name (migration 0005), and the
settings are transaction-local. Memberships are still read on every request, so a revoked role takes effect at once.
There is no membership cache, and so no invalidation to get wrong across replicas. A storage without the method (the
in-memory one) takes the old path through `IdentityService.signedIn`.

## What stays: four round trips per repository call

Every organisation-scoped call is its own transaction: `begin`, one `select` that sets the organisation (and the plain
role, when the connection must drop to it), the query, `commit`. Two ways to bring this down, both larger changes:

- **One transaction per request** (a unit of work bound to the request). It saves three round trips for each call after
  the first, but holds a connection and a transaction open across the handler, including any awaits on agents or
  other services. That needs an explicit decision on which routes may do this.
- **Pipelining `begin` with the scope statement.** This needs control over the driver below Drizzle (one simple-protocol
  message carrying both). That is driver work and must be checked on node-postgres and PGlite.

The list routes measured make one repository call, so authentication was the largest share. Measuring under load against a
hosted Postgres is still to do.
