---
'kramahq': minor
'@kramahq/server': patch
'@kramahq/contract': patch
'@kramahq/agent-runtime': patch
'@kramahq/engine': patch
---

`krama demo` runs the built-in demo (one run on scripted agents: nothing to install or sign in to, nothing spent) from the published package, as `pnpm demo` does in a checkout; `@kramahq/server` exports `runDemo` for it. The `kramahq` package carries the built web app, so `npx kramahq serve` serves it with no flag; `--ui-dir` still serves another build. `@kramahq/contract` builds `openapi.json` with the package, so its `./openapi.json` export resolves. The `./backends/*` export of `@kramahq/agent-runtime` points at the descriptors the package ships. Placement no longer puts an agent that signs in with a subscription login (stated, or its backend's default when the agent states no `authMode`) on someone else's shared runner; the refusal names the modes to set instead. Every published package carries its LICENSE, and a pack fails when a path its package.json names is missing.
