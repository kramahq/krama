---
'@kramahq/pack': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/runner-hub': minor
'@kramahq/server': minor
---

Agents start where their run's placement decided. A pack may state `placement` in `krama-pack.yaml` (`default`, `orchestrator`, per agent id); creating a run decides each agent's place, records it on the run with the reason, and refuses a run that cannot be placed with a plain explanation. The runtime's `place` follows the recorded decision (the run's own sandbox for hosted agents; a run whose runner is away is placed again only while nothing of it has started). `--hosted-packs` and the development `preferClientRunner` are deprecated aliases for a server-wide `hosted` default and the `preferClient` policy. New `--hosted-auto` (`KRAMA_HOSTED_AUTO`) lets automatic placement host agents that have an organisation credential.
