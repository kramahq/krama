# @kramahq/scheduler

## 0.1.0

### Minor Changes

- 44d5f87: Organisations. The contract has an `Organization` resource with `org_` ids and the built-in `org_local`; a principal belongs to organisations with roles in each, and `/me` reports the organisation the caller acts in and their memberships. In the engine, every port that holds tenant data hands out one organisation's view (`forOrg`), and the use cases of an engine act in one organisation. A local server holds `org_local`, and its static token is an admin there.
- c4f0b0e: Add triggers. A schedule starts a run of a pack from a cron expression, an interval, a single time or a signed webhook. Schedules can be paused, resumed, fired now and previewed, keep a history of their fires, skip or allow overlapping runs, and either catch up with one run or drop the fires missed while the server was down. A run can sleep until a time and is woken by a timer (new run status `waiting`, events `run.waiting` and `run.woken`). Decisions expire through the same timer queue. Orchestrators get the tools `sleep_until`, `schedule_create`, `schedule_list` and `schedule_cancel`; a schedule made by an agent stays `proposed` until a person confirms it.

  Webhooks are protected against replay: the signature covers a timestamp (`x-krama-timestamp`, accepted within five minutes) and each delivery id is remembered for 24 hours. **Breaking:** `x-krama-signature` is now `sha256=HMAC(secret, timestamp + "." + body)`; a signature over the body alone is refused. GitHub-style `x-hub-signature-256` is accepted with `x-github-delivery`.

### Patch Changes

- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [d26503f]
- Updated dependencies [b44bc05]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0
