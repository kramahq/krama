---
'kramahq': patch
---

The agent wrappers are a2a-claude 1.5.0, a2a-codex 2.4.0, a2a-copilot 3.3.0, a2a-opencode 2.4.0 and a2a-antigravity 1.3.1. A tool that takes its key in its address works on every agent, where before only Antigravity filled it in, so the Studio no longer warns about one. Krama fetches the new versions itself the first time an agent starts. If you have Krama use wrappers you installed yourself, update them.

A new Codex or Copilot agent starts with the model `auto`: the first one your account can use. Before, it got a model by name (`gpt-5-codex`, `gpt-4.1`) that many accounts do not have, and failed on its first run.
