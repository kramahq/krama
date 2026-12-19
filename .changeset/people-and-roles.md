---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/server': minor
'@kramahq/sdk': minor
'@kramahq/mock': minor
'@kramahq/ui': minor
---

A People page under Manage, for administrators. It lists everyone who has signed in to the organisation with the role each holds, and an administrator changes a role from there: the dialog says what the person gains or loses before anything is changed, and the only administrator cannot be made something else. The ids, dates and what each role may do are behind "Details". New routes `GET /members` and `PATCH /members/{userId}` (administrators only) back it; the identity directory gains `members(orgId)`.
