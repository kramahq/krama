# @kramahq/builder

## 0.1.0

### Minor Changes

- deeaf88: Add the agent catalogue: the agent pool found by what an agent is for. `GET /agent-catalogue` searches in plain words
  and ranks the answer; each agent says what it needs, what it can change, what it costs to run and whether it can run
  here. Four reviewed agents ship with Krama (web researcher, library documentation researcher, reviewer, writer) and
  the agents an organisation installed from git are listed beside them. Nothing is allowed by being listed: an
  administrator allows or blocks an agent, and each decision is audited. In the Studio a catalogue agent is added to a
  team with `{ kind: 'catalogue' }`: an installed agent as its git source pinned to its commit, a reviewed one written
  whole into the pack, so the pack runs on another instance with no catalogue. `POST /agents/match` is unchanged.

  The reviewed agents are kept in git (`kramahq/krama-packs`, `agents/`) and a team that adds one refers to the commit it is pinned to.

- a208a77: Finish the git home's agents. An independent agent kept in the git home is changed in the app
  (`PUT /git-home/agents/{id}`: description, model, instructions or its whole `config.json`, with a `preview` diff), as
  a commit by the person followed by the push. A pack that pins an older commit of it says an update is available
  (`home.behind` on the Studio outline, `uses[].behind` on the agent), and `POST /git-home/agents/{id}/update` moves the
  Studio packs to the newest commit in one step after a preview. The Studio change `bringIntoPack` brings an agent taken
  from git back into its pack, and `pinAgent` moves the commit a pack pins. `DELETE /git-home/agents/{id}` and
  `DELETE /git-home/repositories/{name}/packs/{pack}` remove an agent or a pack from the home, refused while a pack, an
  installed agent or a run still uses it, saying which; `GET /git-home/repositories/{name}/contents` lists what a
  repository holds. `makeIndependent` on an agent taken from git elsewhere (a reviewed agent) makes an editable copy in
  the git home. A push that did not reach the remote is tried again by itself with a bounded backoff, told from the
  repository after a restart, and shown as `push.retry`.
- 7893e8a: Every agent is in the agent catalogue, as one of two kinds. An `independent` agent has a place of its own (a directory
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

- 2a40006: Add the tool catalogue: one place where an organisation describes the tools (MCP servers) its agents may be given.
  A tool is described once and Krama writes the entry each backend reads. Nothing is allowed by being listed: an
  administrator allows a tool, which pins its description, hosts and secrets, and a newer description is not used until it
  is allowed again. New routes under `/tools`, the Studio change `useTool`, and the table `tool_catalogue`.

### Patch Changes

- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [b44bc05]
- Updated dependencies [270dfdd]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [cc5a6a9]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
  - @kramahq/contract@0.4.0
