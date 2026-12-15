---
'@kramahq/runner-protocol': minor
'@kramahq/runner-link': patch
---

The overlay of a spawn now has an allow-list on top of the deny-list (owner decision, 2026-12-16): `overlayConfigViolations` always refuses the dangerous keys (`command`, `args`, `env`, `cwd`, stdio transports, …) and, when the list is narrower than its default `*`, any key it does not name; `narrowOverlayAllow` combines an organisation's and a runner's lists so the narrowest wins. `PROTOCOL.md` records the decisions on tokens versus binding and on the overlay. The in-memory transport no longer schedules a timer with a negative delay.
