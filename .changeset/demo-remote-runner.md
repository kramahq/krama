---
'@kramahq/server': minor
---

`krama-demo --remote-runner` runs the walking-skeleton pack with its agents in a separate process: it serves the API on a loopback port with the development runner endpoint, prints the `krama-runner connect --dev` command that starts the runner (with the demo backend and agent script), waits for it to connect and then runs the pack. The timeline also shows when a runner connects, resumes or is reset.
