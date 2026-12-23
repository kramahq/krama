---
'kramahq': patch
'@kramahq/runner-cli': patch
---

Clean up a wrapper left behind by a crash without asking Windows for its command line, which is very slow on some machines. When an agent is ready, the process listening on its port is recorded, and the next start finds and stops it by that process id. The command-line lookup stays as a fallback for older records.
