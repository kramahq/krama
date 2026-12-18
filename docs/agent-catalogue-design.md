# Agent catalogue: design of the first version

Issue #147. Read with `docs/tool-catalogue-design.md`, whose shape this follows, and ADR-0019 (the agent pool). The
decisions that were already made are not repeated: git is the source of truth, a pack stays self-contained, nothing is
allowed by being listed, and the pool's install, consent, update and rollback flows are kept as they are.

## 1. What it is, in one paragraph

The agent pool, described so an agent can be found by what it is for. It is not a second catalogue: it is a view over
two things that already exist or are code. **Reviewed** agents ship with Krama, the same for everyone. **Installed**
agents are the ones an organisation put in its pool from git (`/agent-definitions`). Each is shown with its purpose,
what it needs, what it can change, whether it can run here and whether it is allowed. Choosing one writes it into the
pack. Nothing reads the catalogue when a run starts, and no call to an agent goes through it.

## 2. Where the purpose and the needs live

**Recommendation: in git, with the agent, and derived rather than declared a second time.**

| What                       | Installed agent (git)                                                                 | Reviewed agent (ships with Krama)                     |
| -------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Name, purpose, description | The agent card in its `config.json`, at the pinned commit                             | Written in code (`apps/server/src/agents/shipped.ts`) |
| Words it is found by       | The card's skills and their tags                                                      | `purposes`                                            |
| Backends                   | The one its config is written for                                                     | Any backend here; it is written for the one chosen    |
| Tools it carries           | The `mcp` entries of its config, matched to the tool catalogue by package or address  | Tool catalogue ids                                    |
| Secrets, by name           | The variables its install binds, and those its catalogue tools read                   | Those its catalogue tools read                        |
| What it can change         | The most its tools can do; `unknown` if a tool is not in the catalogue or it has none | Declared by Krama's maintainers                       |
| Cost indication            | The definition's cost hint if it has one; otherwise `unknown`, with the model named   | `low`, `medium` or `high`, with a sentence            |

Stored beside the pool, per organisation (`catalogue.json` in the organisation's pool directory, next to the pool's own
registry): only the **decision** about an agent (`candidate`, `allowed`, `blocked`, who, when) and, for a reviewed agent,
the version that was allowed.

The trade-off. Because nothing is declared twice, a description cannot drift from the agent it describes, and an agent
from any repository shows up with no extra file. The cost is that an installed agent has no author's word on risk or
cost: Krama says `unknown` where it cannot tell, and does not guess. An optional file in the agent's directory that
declares purpose words, risk and cost (and travels with it) is the next step; it is not built here.

## 3. How search ranks

Lexical and cheap; no model and no embedding. The question loses its filler words ("something that reviews contracts"
is asked about `reviews` and `contracts`) and each word loses its ending. Each remaining word is looked for in the
agent's name (weight 3), the words it is listed under (3), its purpose (2) and its description (1); the best place
counts. The score is the sum over the most it could be. An agent that matches no word is left out, so an empty answer
means nothing fits, and the answer then carries a `note` that says so. Each result says why it matched.
`rankAgents` in `packages/engine/src/domain/agent-catalogue.ts`.

## 4. The reviewed set

Four agents, defined in code like the reviewed tools: a web researcher (carries Web search), a library documentation
researcher (carries the hosted documentation tool), a reviewer and a writer (no tools). Each is a plain agent: its
whole behaviour is the instructions written there and the reviewed tools it carries, so what is listed is what runs. A
test writes each one into a pack for every backend and puts it through the pack validator.

A reviewed agent is a candidate in each organisation until an administrator allows it. Allowing the agent does not allow
its tools: each tool keeps its own state in the tool catalogue, and adding the agent to a team is refused, naming the
tool, until the tool is allowed too.

## 5. What choosing an agent writes

`{ op: 'addAgent', agent: { kind: 'catalogue', agent, backend? } }` on `POST /studio/packs/{name}/changes`.

- An **installed** agent is written as its git source pinned to the commit it is installed at: `repo@<sha>#dir`. (The
  older `kind: 'pool'` writes the ref it was installed from and is unchanged.)
- A **reviewed** agent is kept in git too: `agents/<id>/<backend>/config.json` in `kramahq/krama-packs`, rendered from
  its definition in code (`apps/server/src/agents/shipped.ts`) by a test that also checks a checkout of that repository
  matches (`KRAMA_AGENTS_DIR`, and `KRAMA_AGENTS_WRITE=1` to write). It is written as `repo@<sha>#agents/<id>/<backend>`,
  the commit named in `REVIEWED_AGENTS_SHA`, so a pack names exactly what runs. Changing a reviewed agent is: change the
  definition, render, merge in `krama-packs`, move the pin. An agent written for a model chosen by hand is still written
  whole, because the pinned files fix the model.

An agent that is not in the catalogue, not allowed, or blocked is refused in words a person can act on, and nothing is
saved. Only people allow: the Studio's builder can search and choose, and has no way to the route that allows.

## 6. Can it run here

`canRunAgent` answers `yes`, `no` or `unknown` with reasons for this server, each runner and the hosted sandbox, from
what is already known: whether this instance has one of the agent's backends switched on, and the tool catalogue's own
answer for each tool it carries. A runner does not report which backends it has, so it is `unknown` there, with what to
look at named. Nothing is started.

## 7. HTTP API

| Route                                     | Who    | What                                                                                     |
| ----------------------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `GET /agent-catalogue?q=&status=&origin=` | viewer | List, or search in plain words, ranked. Empty with a `note` when nothing fits.           |
| `GET /agent-catalogue/{id}`               | viewer | One agent, with `places` (can it run here), `usedBy` and, if reviewed, its instructions. |
| `PATCH /agent-catalogue/{id}`             | admin  | `status`: allow, block, back to candidate.                                               |

`POST /agents/match` and every `/agent-definitions` route are unchanged. Audit kinds on the organisation's control chain:
`agent.allowed`, `agent.blocked`, `agent.unallowed`, each against the person, with the version, risk, tools and secret
names and never a value. Installing, updating, rolling back and removing keep their `agent_definition.*` records.

## 8. The open questions

**Where do the description and needs live?** Section 2: in git with the agent; derived from its card and config.

**How is a description kept true when the instructions change?** It is read from the pinned commit and read again on
every update, whose preview already shows the diff. For a reviewed agent the description and the instructions are one
entry with one version, changed together in review.

**How does search rank?** Section 3. Lexical over purpose, description and the card's skills.

**How do the tools an agent carries show up?** As the tool catalogue's tools, with that catalogue's own risk and allow
state, matched from the agent's entries (`matchTool`). A tool the catalogue does not know is listed by its entry name
and makes the risk `unknown`.

**How does a reviewed agent get updated on an instance that pinned an older version?** A new Krama release carries the
new version. The organisation keeps the one it allowed; the agent shows "update to review" until an administrator
allows again. Packs that already have the agent hold their own copy and do not change.

## 9. Not in this version

- A declaration file in the agent's git directory (purpose words, risk, cost).
- "Where used" for reviewed agents: the copy in a pack carries no link back, so it is said to be untracked.
- Telling a team that its copy of a reviewed agent is older than the allowed one, and a Studio issue for a blocked agent.
- Whether each secret is already bound; a runner reporting its backends.
- Moving the decisions into the database, which should happen with the pool's own registry, not before it.
- Proposing a pinned update for an installed agent from the catalogue view; update and rollback stay on the pool's screen.
