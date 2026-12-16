---
'@kramahq/engine': patch
'@kramahq/orchestrator-mcp': patch
---

Enforce a run's budget cap. A cost report that reaches the cap opens one budget decision whatever the run is doing
(including while another decision is pending), and answering a decision, Resume, a wake-up and recovery after a restart
no longer set the run going until a person raises the cap, waives it or stops the run. An orchestrator turn that is
running when the cap is reached is ended. "Raise the cap" refuses a figure that is not above what was already spent.
