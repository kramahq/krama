# Independent agents and the git home: design of the first version

Issue #149. Read with `docs/agent-catalogue-design.md`, whose shape and rules this follows, and ADR-0015 and ADR-0022
(each Studio pack is a git repository of its own). What was already decided is not repeated: git is the source of
truth, a pack names exactly what runs, nothing is allowed by being listed, and nothing reads the catalogue when a run
starts.

## 1. What it is, in one paragraph

Two things, built together. **Every agent is in the catalogue, and there are two kinds**: an _independent_ agent has a
place of its own (a directory in git, or an address someone else serves it at), so any pack can use it by reference; an
agent that is _part of a pack_ is written inside that pack's file, is listed to be read, and is never offered to another
pack. **A git home** is where what is made in the app is kept: shared repositories an administrator names, each holding
many agents and many packs, one directory each. "Make independent" moves an agent from the first kind to the second by
committing it to the git home and rewriting the pack's entry to name that commit.

## 2. The two kinds

An agent has exactly one source in a pack (`packages/pack/src/load.ts`): `config`, `git` or `external`. That is the whole
rule:

| Source in the pack  | Kind           | In the catalogue                                                       |
| ------------------- | -------------- | ---------------------------------------------------------------------- |
| `git: repo@ref#dir` | `independent`  | One entry for the directory, whatever commit each pack pins            |
| `external:`         | `independent`  | One entry for the address                                              |
| `config:` (inline)  | `part_of_pack` | One entry for that pack's agent, with `partOf: { where, pack, agent }` |

Where the catalogue knows an agent from is its `origin`:

- `reviewed`: ships with Krama. Its `source` is now the pinned git directory a pack is given
  (`repo@sha#agents/<id>`, `perBackend: true`), not `embedded`; `embedded` remains only for a build with no pin.
- `installed`: in the organisation's pool (`/agent-definitions`).
- `home`: a directory `agents/<name>/<backend>/` of a repository of the organisation's git home.
- `pack`: found only in a pack the organisation has, a Studio draft or an installed pack. Either an independent agent
  nobody installed (a git reference or an address), or an agent that is part of the pack.

One agent is listed once. A git reference in a pack that names an installed agent, a home agent or a reviewed agent's
pinned directory is that agent's _use_, shown under "used by" with the commit the pack pins; it is not a second entry.
Two packs naming the same directory at different commits are one entry with two uses.

Ids: reviewed and installed agents keep theirs. The catalogue makes one for the rest: a letter and twelve characters of
a hash of what names the agent (`h-` repository and directory, `g-` the same for a reference found in a pack, `x-` the
address, `p-` the pack and the agent's id in it). They are stable and fit the existing `/agent-catalogue/{id}` route.

**Allowed or not.** A reviewed agent is a candidate until an administrator allows it (unchanged). An installed agent
and a home agent are the organisation's own choice or work and are allowed until someone blocks them. An independent
agent known only from a reference in a pack is a candidate: nobody here looked at it. An agent that is part of a pack
has nothing to allow, because it is never offered; allowing or blocking it is refused in words.

**Choosing one** writes a reference and nothing else: `repo@sha#dir` for an agent in git, the address and the _name_ of
the secret for an external one. Choosing an agent that is part of a pack is refused with what to do instead ("make it
independent in that pack first"). A config is never copied from one pack into another.

## 3. Make independent

`{ op: 'makeIndependent', agent, name?, repository? }` on `POST /studio/packs/{name}/changes`.

1. The agent's directory is made from the draft: `config.json` is its config; the instructions file and the skills its
   config reads are moved beside it (`instructions/<file>`, `skills/<name>/…`) and the config's paths are rewritten, so the
   directory is whole. A path outside the pack is refused.
2. It is committed to `agents/<name>/<backend>/` of the git home, by the person, as one commit that touches only that
   directory. A directory that already holds a different agent is refused ("give this one another name"); one that
   holds exactly this is the same agent kept twice and gives the commit it already has.
3. The pack's entry loses `config` and gains `git: <repo>@<that commit>#agents/<name>/<backend>`. What is the pack's
   own about the agent stays in the pack: its role there, the secrets it is given, who it calls.
4. The draft is saved, then the repository is pushed (section 5), and the answer says how each went (`home` on the
   change result).

It writes a commit, so it cannot be previewed, and it is refused where the organisation has no git home. A new agent is
made independent by sending `addAgent` and `makeIndependent` in the same request; the second sees what the first made.

The commit is made before the draft is saved, because a pack can only name a commit that exists. If the save then
fails, the agent's directory is in the git home with no pack naming it; it is listed as a home agent and sending the
change again gives the same commit.

## 4. The git home

**A repository is shared.** It holds many agents and many packs, each in a directory of its own, in the layout
`kramahq/krama-packs` already uses:

```
agents/<name>/<backend>/config.json   (+ instructions/, skills/)
packs/<name>/krama-pack.yaml          (+ the pack's other files)
```

So a pack's pin is a commit and a directory, two packs can pin one agent directory at the same or at different commits,
and updating an agent never changes a pack until someone moves its pin.

**The setting** (per organisation, administrators only, on the control chain as `git_home.repository_set` and
`git_home.repository_removed`): a list of repositories, each a name, an address, a branch (default `main`) and
optionally the _name_ of a secret to push with; one is the default. When creating a pack or making an agent independent
a person may choose another repository from that list by name. They cannot type an address there: a credential is only
ever sent to an address an administrator set.

Kept in `orgs/<orgId>/git-home/`: `home.json` (the list, and how the last push of each went) and one clone per
repository under `repos/`. It is a file beside the clones, like the agent catalogue's decisions beside the pool,
because everything it describes is git on disk; it moves to the database with those.

**What is written, and when.**

- Making an agent independent: its directory, at once.
- Creating a pack in the Studio: `packs/<name>/` with the pack as it starts, unless the person chose not to
  (`repository: null`) or there is no git home.
- Publishing a version of such a pack: `packs/<name>/` then holds that version.

A draft's saves stay in the pack's own repository, as before. Each Studio pack keeps its own local repository and its
optional remote exactly as they were (ADR-0015, ADR-0022); the git home is in addition.

**Reading back.** A pack names a home agent by the repository's address. `Sources` (the mirrors every pack and the
Studio read git through) is told which remotes this installation keeps a clone of, and fetches those from the clone and
not over the network. So a commit made here can be used at once, before it is pushed and while the remote is down, and
reading it needs no credential.

## 5. Commit, then push

The app commits when the person confirms. Then the app pushes; there is no git hook. A hook lives in one clone, fails
where nobody sees it, and would need the credential on disk.

The push is a step of its own with a state per repository, kept and shown:

| State                  | Meaning                                                                         |
| ---------------------- | ------------------------------------------------------------------------------- |
| `empty`                | Nothing was written yet.                                                        |
| `pushed`               | The remote has every commit.                                                    |
| `committed_not_pushed` | Commits are kept on this instance and were not sent yet. `ahead` says how many. |
| `push_failed`          | Sending was tried and did not work. `reason` says why. The commits are kept.    |

A failed push is an answer, not an error: `POST /git-home/repositories/{name}/push` returns the repository with its
state, and can be called again by anyone who authors. A repository that holds commits that were not pushed cannot be
removed or pointed at another address.

**Several writers, one repository.** Before a commit and before a push the clone fetches the branch. If the remote
moved, what it has is joined with a _merge_, never a rebase and never a forced push: a rebase would give a commit a new
id, and packs pin commits by id. Two writers who changed different directories are joined without anyone noticing. Two
who changed the same file are a conflict: the merge is undone, the state is `push_failed` with words that say so, the
remote is untouched and the local commit is kept. A push the remote refuses because it moved in between is fetched,
joined and tried once more.

## 6. Credentials

A repository names a secret of the organisation's secret store; it never holds one.

- The address is https or ssh and is refused if it holds a user name, a password or a query. It ends up in pack files.
- For https the secret's value is given to git as an `Authorization` header scoped to that repository's address, in
  the environment of the one command (`GIT_CONFIG_COUNT`). It is in no config file, no address, no argument and no
  process listing. A value with a colon is `user:password`; `Bearer <token>` is sent as a bearer token; any other is
  used as a token, with the user name `x-access-token`. What to store for each git host is in
  [git-home-hosts.md](git-home-hosts.md).
- For ssh the key of the machine Krama runs on is used, and naming a secret is refused. An ssh command the operator
  configured (`core.sshCommand`, `GIT_SSH_COMMAND`) is used as it is; otherwise git runs `ssh -o BatchMode=yes`, so
  a host whose key is not in `known_hosts` is refused rather than asked about.
- A push has one deadline for all its network steps (45 s by default), because it answers an HTTP request.
- Anything git says that is shown or recorded is scrubbed of the value in every form it takes, and the value is
  registered with the server's redactor.
- A file about to be committed that holds something shaped like a credential is refused, with the file's name.

The audit records the repository's name, its address, the branch, the commit and the _name_ of the secret.

## 7. HTTP API

| Route                                     | Who    | What                                                             |
| ----------------------------------------- | ------ | ---------------------------------------------------------------- |
| `GET /agent-catalogue?kind=&origin=`      | viewer | Now every agent; `kind` and the new origins filter.              |
| `GET /git-home`                           | author | The repositories, each with its push state. `canEdit` for admin. |
| `PUT /git-home/repositories/{name}`       | admin  | Add or change one: `url`, `branch`, `credential`, `default`.     |
| `DELETE /git-home/repositories/{name}`    | admin  | Stop using one. Refused while it holds unpushed commits.         |
| `POST /git-home/repositories/{name}/push` | author | Push; answers with the state. The retry.                         |
| `POST /studio/packs/{name}/changes`       | author | New op `makeIndependent`; the result carries `home`.             |
| `POST /studio/packs`                      | author | `repository`: which home repository, or `null` for none.         |
| `GET /studio/packs/{name}`, publish       |        | `home` on the pack; `home` or `homeProblem` on a publish.        |

Audit kinds: `git_home.repository_set`, `git_home.repository_removed`, `git_home.committed`, `git_home.pushed`,
`git_home.push_failed`.

## 8. In the web app

Mobile first (375 px), and two audiences on every screen: a person who uses the app sees a plain default; an
administrator opens the detail.

- **Find an agent**: each row says its kind. An agent that is part of a pack says "Part of pack X", has no "add"
  anywhere, and its page says how to use it elsewhere (make it independent in that pack). A filter separates the two
  kinds. The detail (the git reference, the commit, each pack's pin) is behind "Details".
- **In the Studio**: an agent written in the pack has "Make independent", with a plain confirmation that says what
  happens and where it goes, and then the two steps with their outcome: committed, pushed (or not, with the reason and a
  retry). Adding a new agent offers the same as a checkbox. The agent picker never lists an agent that is part of a pack.
- **Settings, Git home**: the repositories with their push state and a retry. An administrator adds one with an
  address, and under "More options" a branch and a secret chosen by name.

## 9. The open questions

**Push by the app or by a hook?** The app (section 5). A person who manages a clone themselves can still install a hook
there.

**One repository per agent, or a shared one?** Shared, one directory per thing, as `repo@ref#dir` already addresses a
directory. A repository per agent would mean creating repositories with the host's API and a credential that may do
so.

**What does a pack name while the push has not worked?** The same reference. It reads from the clone kept here, so the
pack works on this instance; another instance cannot read it until the push works, and the state says so.

**Are reviewed agents changed?** No. They stay pinned to `kramahq/krama-packs`; only what the catalogue shows as their
source changed.

## 10. Not in this version

- Editing an independent agent in the app. Its files are in git; a pack that wants its own variant replaces the agent
  with one of its own. An "edit and commit" flow for a home agent is the next step.
- "Update available" with a one-step bump for a pack that pins an older commit of a home agent. The catalogue shows
  each pack's pin and the agent's newest commit; moving the pin is `replaceAgent` with the git source today.
- Bringing an independent agent back into a pack, and removing an agent or a pack from the git home.
- Making an agent independent in a repository of its own, or creating a repository on a git host.
- A credential for _reading_ someone else's private repository through `Sources`; only the git home uses the secret
  store.
- A push that is retried in the background. The retry is a person's.
- The settings in the database (they move with the pool's registry and the catalogue's decisions).
