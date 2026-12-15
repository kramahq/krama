---
'@kramahq/store': minor
'@kramahq/engine': minor
'@kramahq/server': minor
---

Organisations in the database. Every tenant-owned table has an `org_id`; migration `0004_organizations` adds an `organizations` table, moves everything a database already holds into the built-in `org_local`, and puts row-level security on every tenant table (`FORCE ROW LEVEL SECURITY`, a policy keyed on the transaction's `app.org_id`), so a query without an organisation sees nothing. The store, event log, memory and audit ledger are roots whose `forOrg` hands out one organisation's view; each runs its statements in a transaction that sets the organisation, and drops to the plain role `krama_app` first when the connection is a superuser (as PGlite's is). Hosted operators should connect as a plain role that owns the tables. The timer loop claims due jobs of every organisation in one fair statement (`TenantStore.allOrgJobs`). Audit chains are now per organisation.
