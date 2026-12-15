---
'@kramahq/agent-runtime': minor
'@kramahq/orchestrator-mcp': minor
---

Recover after a crash. On start the server stops agent processes left by the previous server, marks the runs that were in flight as interrupted and, by default, resumes them with a brief of what happened; sleeping runs and runs waiting for a decision carry on. A run that is recovered three times without progress is held for a person.

On Windows a wrapper is now started as node on its own script instead of through its `.cmd` shim, so the recorded process is the wrapper itself. A leftover wrapper whose recorded process is gone is found by its port together with its config path, never by the port alone. Set `KRAMA_AGENT_SHIM_LAUNCH=1` to start wrappers through the shim as before.
