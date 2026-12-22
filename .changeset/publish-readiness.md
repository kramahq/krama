---
'kramahq': minor
'@kramahq/server': patch
'@kramahq/contract': patch
'@kramahq/agent-runtime': patch
'@kramahq/engine': patch
'@kramahq/runner-hub': patch
---

`krama demo` runs the built-in demo (one run on scripted agents: nothing to install or sign in to, nothing spent) from the published package, as `pnpm demo` does in a checkout; `@kramahq/server` exports `runDemo` for it. The `kramahq` package carries the built web app, so `npx kramahq serve` serves it with no flag; `--ui-dir` still serves another build. `@kramahq/contract` builds `openapi.json` with the package, so its `./openapi.json` export resolves. The `./backends/*` export of `@kramahq/agent-runtime` points at the descriptors the package ships. A subscription login (stated, or its backend's default when the agent states no `authMode`) now only serves its owner: placement refuses it on someone else's shared runner, and on a shared server (sign-in set up, or an organisation other than the built-in one) it is refused on the server's own runner too, by placement and again when the agent starts, so such a server signs agents in with an API key or a cloud credential only. Each refusal names the modes to set. One person's own install, `krama demo` and `pnpm demo` are unchanged. Every published package carries its LICENSE, and a pack fails when a path its package.json names is missing.
