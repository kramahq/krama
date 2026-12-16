---
'@kramahq/runner-core': minor
'@kramahq/runner-protocol': minor
---

A runner on a person's machine can keep it awake while an agent runs, as its local policy says (`keepAwake`: `while-running`, `always` or `never`, and `keepAwakeOnlyOnMains`). It uses the operating system's own inhibitor with no native module and no administrator rights (`caffeinate` on macOS, `systemd-inhibit` on Linux, `SetThreadExecutionState` through Windows PowerShell), tied to the runner's process so nothing is left behind if the runner dies. The runner reports the state in its capabilities (`keepAwake`).
