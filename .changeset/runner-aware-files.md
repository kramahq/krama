---
'@kramahq/runner-protocol': minor
'@kramahq/runner-core': minor
'@kramahq/runner-hub': minor
'@kramahq/orchestrator-mcp': minor
'@kramahq/server': minor
---

Agents on another machine work fully. Download links in tool results name the agent's own stand-in (`krama-standin://endpoint/artifacts/...`), and the stand-in resolves them to its loopback address, so a link works wherever the agent runs. Attached files are no longer copied on the server's disk: a spawn lists them (`inputs`, behind the feature `spawn.inputs`) and the runner fetches each by reference through its link into the run's shared workspace, checking size and sha256, under the same `inputs/<name>` paths and manifest. A workspace has one id everywhere: `shared`, or the agent's directory name, which is now also what `RunnerAgent.workspaceId` carries (it was a relative path).
