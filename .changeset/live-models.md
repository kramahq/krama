---
'kramahq': patch
'@kramahq/contract': patch
'@kramahq/sdk': patch
---

The Studio shows the models your account can use now, asked of the provider itself, in place of a list that came with Krama. A model that comes out today is there after **Refresh**, without a new version of Krama. Each machine asks with the sign-in its agents use (a key saved in Krama first), nothing is sent to a model, and when there is no list the Studio says why. Claude, Codex and OpenCode list theirs; GitHub Copilot does for the accounts it gives a list; Google Antigravity has none.

A new agent starts with the model `auto`: its provider chooses, and the Studio says which one that is today. Before, a new Claude agent was tied to the Opus of the day Krama was released. Agents you have keep their model. Checking a pack now says when a model is not in the list of your account.

The agent wrappers are a2a-claude 1.6.0, a2a-codex 2.5.0, a2a-copilot 3.4.0, a2a-opencode 2.5.0 and a2a-antigravity 1.4.0, which Krama fetches itself. With `auto`, Codex now takes the first model of the Codex that runs the agent, and not of another one in the PATH.

For programs: `GET /backends/{id}/models` and `POST /backends/{id}/models/refresh`.
