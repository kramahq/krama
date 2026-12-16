---
'@kramahq/server': patch
---

Packs given with `--pack` are loaded before interrupted runs are recovered, so a run of one is no longer blocked with
"Pack not found" after a restart. `krama-demo --help` prints the usage instead of running the demo.
