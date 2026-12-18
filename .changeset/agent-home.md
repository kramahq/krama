---
'@kramahq/contract': minor
'@kramahq/builder': minor
'@kramahq/git': minor
'@kramahq/sdk': minor
---

Every agent is in the agent catalogue, as one of two kinds. An `independent` agent has a place of its own (a directory
in git, or an address someone else serves it at) and any pack can use it by reference; an agent that is `part_of_pack`
is written inside one pack, is listed to be read (`partOf` names the pack) and is never offered to another pack.
`GET /agent-catalogue` now also lists the agents found in the organisation's packs and in its git home, takes a `kind`
filter, and shows a reviewed agent's pinned git directory as its source instead of `embedded`.

Add the git home: repositories an administrator names (`/git-home`), one the default, where what is made in the app is
kept. A repository is shared and holds many agents (`agents/<name>/<backend>/`) and many packs (`packs/<name>/`). The
Studio change `makeIndependent` commits an agent of a pack to a directory of its own there and rewrites the pack's entry
to a reference pinned to that commit, so another pack can use the same agent by naming the same commit; a config is
never copied into a second pack. A pack made in the Studio is kept there too. The app commits when a person confirms
and then pushes as a step with a state (`pushed`, `committed_not_pushed`, `push_failed` with the reason) that can be
tried again; nothing is forced and a failed push never loses a commit. A repository names the secret it is pushed with
and never holds a credential.
