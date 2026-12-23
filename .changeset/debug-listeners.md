---
'kramahq': patch
'@kramahq/runner-cli': patch
---

Set `KRAMA_DEBUG_LISTENERS=1` to write how long each lookup of the process listening on a port takes, and what it returned. This finds out why the lookup is slow on some Windows machines.
