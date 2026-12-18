---
'@kramahq/contract': minor
'@kramahq/engine': minor
'@kramahq/builder': minor
'@kramahq/sdk': minor
---

Add the agent catalogue: the agent pool found by what an agent is for. `GET /agent-catalogue` searches in plain words
and ranks the answer; each agent says what it needs, what it can change, what it costs to run and whether it can run
here. Four reviewed agents ship with Krama (web researcher, library documentation researcher, reviewer, writer) and
the agents an organisation installed from git are listed beside them. Nothing is allowed by being listed: an
administrator allows or blocks an agent, and each decision is audited. In the Studio a catalogue agent is added to a
team with `{ kind: 'catalogue' }`: an installed agent as its git source pinned to its commit, a reviewed one written
whole into the pack, so the pack runs on another instance with no catalogue. `POST /agents/match` is unchanged.

The reviewed agents are kept in git (`kramahq/krama-packs`, `agents/`) and a team that adds one refers to the commit it is pinned to.
