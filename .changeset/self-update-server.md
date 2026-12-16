---
'@kramahq/server': minor
'@kramahq/engine': minor
---

Organisations choose how their runners update (automatic, with an administrator's approval, or pinned) and the release channel in the runner settings. A platform administrator sets the deployment's rollout through `/runner-rollout`: the minimum version (a runner below it connects only to update), the recommended version per channel, a staged-rollout percentage and a stop. The runner list shows each runner's version, update state and backends with the provider CLI versions. The rollout is kept in `runner-rollout.json` in the home folder.
