---
'@kramahq/sdk': patch
---

Fix `generate:check`: it now formats the generated text with Prettier before comparing, so it passes on a current tree and fails only when the contract changed without a regeneration. A test runs it, so CI catches a stale SDK.
