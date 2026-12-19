---
'@kramahq/contract': minor
'@kramahq/sdk': minor
---

A schedule now carries its `version` in the body, the same number as its `ETag` (`"v3"` is version 3), on a read of one schedule, on the list and in what a change returns. A client that keeps only the body can now make a conditional change with `If-Match: "v3"`; the SDK takes it as `ifMatch: 'v3'`. The UI can change a schedule: its name, request, time, time zone, budget and policies, and a change made on an older copy is refused (412) with a message that says to load the latest.
