---
'@kramahq/engine': patch
---

Count the cost an a2a-claude worker reports when its task finishes under native delegation. It arrives during the
orchestrator's turn, so the run's spend and its cap see it then, and it is kept if the run is stopped.
