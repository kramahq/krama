---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/sdk': minor
---

A schedule can say where its runs go (`target`: a person's machine, or a hosted sandbox) and what to do when that machine is offline or does not accept scheduled runs (`offline`): `wait` up to a deadline (four hours by default), `skip` the fire, or fall back to `hosted` when the organisation allows it and no agent would need a subscription login. A held fire shows on the schedule (`waiting`) and starts, once, when the machine is back. The owner is told through the notifier when a fire is held or skipped, when an unattended run ends, and when an agent of an unattended run needs approval nobody can give.
