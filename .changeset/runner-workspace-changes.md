---
'kramahq': minor
'@kramahq/runner-cli': minor
---

A runner records what each agent turn changed in the agent's workspace and uploads it (ADR-0013). A turn starts when a message goes to an agent and ends when the agent's answers show the task finished or waiting for input (or the answer ends, the next message arrives, or the agent stops). The change is a file-level comparison (git-aware, so ignored files are not part of it) with the content of changed text files up to a size limit (default 1 MiB, which the machine's policy may lower), a unified diff, and a hash and size for larger or binary files. It leaves through `publish` (so secret values are masked), waits in a bounded spool while the control plane is away, and is sent as bodies by hash followed by one `workspace.changes` event. Turn it off with `changes: { enabled: false }`.
