---
'kramahq': minor
'@kramahq/contract': minor
'@kramahq/sdk': minor
'@kramahq/runner-cli': minor
---

An agent gets a skill in three ways. Under More options, Add a skill, you write it, copy it from a repository (`anthropics/skills`, or any address), or take it from a folder on your computer. The list says what each skill is for and which bring scripts. A skill is copied into the pack, from the commit you looked at: what you allowed is what runs, also on another machine and in a sandbox without network. A skill of the pack can be edited.

An agent has settings beside its model: how hard it thinks, whether it asks a person for permission, limits for a turn, and for Codex web search and whether it may change files. "All settings" has every other option its backend takes, with a note on those that ask to be allowed and those left out while the agent is sandboxed.

Packs may use `workspace` for an agent's instructions and skills, the name the agent wrappers now have for it. `memory` still works. Before, the files a `workspace` block named were not found, not checked and not sent to other machines. The Studio writes `workspace` for an agent that has neither. In a pack the block holds instructions and skill folders only: `directory` is left out, because the run says where an agent works, and a skill to fetch from a repository at every start is refused, because it could change after the pack was allowed.

A connected machine now holds the `workspace` block to the rule it had for `memory`: an agent works by the files that came with it, and names no file, folder or repository of its own. **Update connected machines with the server.**

New in the API: `POST /studio/skills/find`, and the changes `addSkillFolder`, `copySkill` and `setSkill`.
