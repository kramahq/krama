---
'kramahq': minor
'@kramahq/runner-cli': minor
---

Agents now follow the instruction files and skills their pack gives them (`memory.instructions`, `memory.skills`), and each agent of a run gets only its own. With earlier wrapper releases most backends ignored them, or gave one agent what belonged to another in the same workspace. **An agent may behave differently after this update: read the instructions of your packs once.**

A skill that comes with a pack can no longer approve tools or run hooks: what its `SKILL.md` says in `allowed-tools` and `hooks` is left out, for every agent and whatever the sandbox setting.

Earlier releases could leave a copy of an agent's instructions in a workspace (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`). They are no longer updated. If you go on working in such a workspace, delete the copy, or restore the project's own file.
