---
'@kramahq/runner-hub': minor
---

The hub offers the `workspace.changes` feature, serves the runner-only `changes` endpoint with `serveChangeBodies` (a body is stored under its own hash or refused), and reports a runner's `workspace.changes` event as a hub event after checking it against its own record of the agent, run, runner and organisation.
