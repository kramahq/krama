---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/store': minor
'@kramahq/scheduler': minor
'@kramahq/sdk': minor
'@kramahq/orchestrator-mcp': minor
---

Add triggers. A schedule starts a run of a pack from a cron expression, an interval, a single time or a signed webhook. Schedules can be paused, resumed, fired now and previewed, keep a history of their fires, skip or allow overlapping runs, and either catch up with one run or drop the fires missed while the server was down. A run can sleep until a time and is woken by a timer (new run status `waiting`, events `run.waiting` and `run.woken`). Decisions expire through the same timer queue. Orchestrators get the tools `sleep_until`, `schedule_create`, `schedule_list` and `schedule_cancel`; a schedule made by an agent stays `proposed` until a person confirms it.

Webhooks are protected against replay: the signature covers a timestamp (`x-krama-timestamp`, accepted within five minutes) and each delivery id is remembered for 24 hours. **Breaking:** `x-krama-signature` is now `sha256=HMAC(secret, timestamp + "." + body)`; a signature over the body alone is refused. GitHub-style `x-hub-signature-256` is accepted with `x-github-delivery`.
