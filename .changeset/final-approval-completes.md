---
'kramahq': patch
---

"Approve and complete" now always completes the run. Before, a run could stay open and end as Blocked, with all its work done, when another question was open at the time. Other open questions are closed, and a run that was paused or blocked while it waited completes too.

Krama asks for the final approval, and the lead agent can no longer ask for the same thing again. When it has a different question, all open questions are shown together on the run page, the final approval last. A plain question can be skipped. If you answer one, the lead acts on it first, and the final approval is asked for again on the result.

A run whose phases are all done no longer waits for ever: it finishes when the lead has nothing left to do, and a run that got stuck this way can be finished with Resume.

The live view writes agent names like every other screen ("QA", "Security architect"), and its captions no longer overlap for a moment when reduced motion is on.
