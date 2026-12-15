---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/scheduler': minor
'@kramahq/server': minor
'@kramahq/sdk': minor
---

Organisations. The contract has an `Organization` resource with `org_` ids and the built-in `org_local`; a principal belongs to organisations with roles in each, and `/me` reports the organisation the caller acts in and their memberships. In the engine, every port that holds tenant data hands out one organisation's view (`forOrg`), and the use cases of an engine act in one organisation. A local server holds `org_local`, and its static token is an admin there.
