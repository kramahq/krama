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

**On an agent taken from git somewhere else** (a reviewed agent, pinned to `kramahq/krama-packs` so a team cannot change
it under the pack), the same change makes an _editable copy_: the agent's directory at the commit the pack pins is
committed whole to `agents/<name>/<backend>/` of the git home, and the pack's entry then names the copy. The original is
not touched, and the copy is the organisation's own to change (section 6a). An agent that is already in the git home is
refused ("change it there").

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

## 5a. Trying the push again by itself

A push that did not get every commit to the remote is tried again by the app, waiting longer each time: half a minute,
one, two, five, fifteen and thirty minutes, then an hour twice. After the eighth it stops and says so, and a person's
push (the retry) starts the tries over. The state is on the repository's push as `retry`: how many tries were made, when
the next is, and whether it stopped. A try is recorded like any push (`git_home.pushed` or `git_home.push_failed`, by
the system, with `automatic: true`).

Nothing about the tries is written down. When the server starts, each organisation that has a git home is opened and its
git home tells from each clone whether it holds commits the remote does not have; those are tried again from the first
wait. So a restart misses nothing, and nothing is tried that was already sent.

## 6a. Changing, updating, bringing back and removing

**Changing an independent agent.** `PUT /git-home/agents/{id}` (the agent catalogue's `h-` id) changes the agent's
directory as one commit by the person, then pushes, with the same states and retry as every write. The plain fields are
`description`, `model` and `instructions`; they are made with the same changes the Studio makes to an agent of a pack,
applied to the agent's own directory, so instructions kept in a file are written to that file. `config` replaces the
whole `config.json` for anything else (tools, skills, settings); it may not change the backend, since a directory is for
one. `expectedSha` is the commit the change was made on: when the agent changed since, nothing is written (`412`).
`preview` answers with git's diff and writes nothing. A credential in what would be committed is refused, as for every
write.

**Update available.** A change never moves a pack: each pack pins a commit. An agent taken from the git home says, in
the Studio outline (`home.behind`) and on its page (`uses[].behind`), whether the pack pins its newest commit.
`POST /git-home/agents/{id}/update` moves the packs that pin an older commit to the newest (or `to`), in one step: each
pack made in the Studio gets a save of its draft with the change `pinAgent`, which moves the commit and keeps everything
else the pack says about the agent. `preview` answers with what changed in the agent since each pinned commit and moves
nothing. An installed pack is not moved there (`skipped`, with why): it takes the newer agent with a new version of its
own.

**Back into the pack.** The Studio change `bringIntoPack` is the reverse of making an agent independent: the agent's
config at the commit the pack pins is written into the pack's entry, and the files of its directory beside the pack under
`agents/<id>/`, with the config's paths moved there. The pack stops naming the commit. The directory in the git home is
not touched, so other packs keep using it. It is a change to the draft like any other, so it can be previewed and undone.

**Removing.** `DELETE /git-home/agents/{id}` and `DELETE /git-home/repositories/{name}/packs/{pack}` commit the removal
of the directory and push it. An agent is refused (`409`) while a pack names it at any commit, an agent of the pool is
installed from it, or a run of such a pack is going on, and the answer names each. A pack is refused while an installed
pack is installed from its directory. A Studio pack kept there stops being kept there; its draft and versions stay. The
history keeps every earlier commit, so nothing that pinned one stops working. `GET /git-home/repositories/{name}/contents`
lists what a repository holds.

Who: anyone who authors, as for making an agent independent. A removal is safe for others because it is refused while
anything names the directory, and it is a commit that can be undone in git.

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

| Route                                               | Who    | What                                                             |
| --------------------------------------------------- | ------ | ---------------------------------------------------------------- |
| `GET /agent-catalogue?kind=&origin=`                | viewer | Now every agent; `kind` and the new origins filter.              |
| `GET /git-home`                                     | author | The repositories, each with its push state. `canEdit` for admin. |
| `PUT /git-home/repositories/{name}`                 | admin  | Add or change one: `url`, `branch`, `credential`, `default`.     |
| `DELETE /git-home/repositories/{name}`              | admin  | Stop using one. Refused while it holds unpushed commits.         |
| `POST /git-home/repositories/{name}/push`           | author | Push; answers with the state. The retry.                         |
| `GET /git-home/repositories/{name}/contents`        | author | The agents and packs a repository holds.                         |
| `DELETE /git-home/repositories/{name}/packs/{pack}` | author | Remove a pack; refused while it is installed.                    |
| `GET /git-home/agents/{id}`                         | author | An agent of the home: config, instructions, uses, pins.          |
| `PUT /git-home/agents/{id}`                         | author | Change it (commit and push); `preview` gives the diff.           |
| `POST /git-home/agents/{id}/update`                 | author | Move the packs that pin an older commit; `preview` first.        |
| `DELETE /git-home/agents/{id}`                      | author | Remove it; refused while anything uses it, saying what.          |
| `POST /studio/packs/{name}/changes`                 | author | Ops `makeIndependent`, `bringIntoPack`, `pinAgent`; `home`.      |
| `POST /studio/packs`                                | author | `repository`: which home repository, or `null` for none.         |
| `GET /studio/packs/{name}`, publish                 |        | `home` on the pack; `home` or `homeProblem` on a publish.        |

Audit kinds: `git_home.repository_set`, `git_home.repository_removed`, `git_home.committed`, `git_home.removed`,
`git_home.pushed`, `git_home.push_failed`.

## 8. In the web app

Mobile first (375 px), and two audiences on every screen: a person who uses the app sees a plain default; an
administrator opens the detail.

- **Find an agent**: each row says its kind. An agent that is part of a pack says "Part of pack X", has no "add"
  anywhere, and its page says how to use it elsewhere (make it independent in that pack). A filter separates the two
  kinds. The detail (the git reference, the commit, each pack's pin) is behind "Details".
- **In the Studio**: an agent written in the pack has "Make independent", with a plain confirmation that says what
  happens and where it goes, and then the two steps with their outcome: committed, pushed (or not, with the reason and a
  retry). Adding a new agent offers the same as a checkbox. The agent picker never lists an agent that is part of a pack.
- **Settings, Git home**: the repositories with their push state and a retry, and when the app will try again by
  itself (or that it stopped). An administrator adds one with an address, and under "More options" a branch and a
  secret chosen by name. "What is kept here" lists a repository's agents (each links to its page) and packs (each with
  Remove, confirmed in plain words).
- **An agent of the git home** (its page in Find an agent): Edit with its description, model and instructions, and
  under "More options" the commit message and `config.json` itself. Review the change (git's diff, the exact lines
  behind "Show the exact change"), then Commit and push, with the push's outcome. "Packs that use it" says "Up to date"
  or "Update available" for each; "Update N packs" previews what changed and which packs move, then moves them. Remove
  is under "More options", disabled with the words of what still uses it.
- **In the Studio, an agent from git**: one in the git home says so, with "Change it" to its page, and "A newer version
  of this agent is in the git home" with Update (preview, then confirm) when the pack pins an older commit. "Bring it
  into this pack" is under "Where it comes from". One from elsewhere (a reviewed agent) has "Make an editable copy".

## 9. The open questions

**Push by the app or by a hook?** The app (section 5). A person who manages a clone themselves can still install a hook
there.

**One repository per agent, or a shared one?** Shared, one directory per thing, as `repo@ref#dir` already addresses a
directory. A repository per agent would mean creating repositories with the host's API and a credential that may do
so.

**What does a pack name while the push has not worked?** The same reference. It reads from the clone kept here, so the
pack works on this instance; another instance cannot read it until the push works, and the state says so.

**Are reviewed agents changed?** No. They stay pinned to `kramahq/krama-packs`, so a team cannot change one under a
pack. A team that wants to change one makes an editable copy ("Make independent" on it): the copy is in the git home and
is the organisation's own; the reviewed agent is not touched.

**Remove: author or administrator?** Author, as for every other write to the home. It is refused while anything names
the directory, and git keeps the history, so removing breaks nobody and can be undone.

## 10. Not in this version

- Making an agent independent in a repository of its own, or creating a repository on a git host.
- A credential for _reading_ someone else's private repository through `Sources`; only the git home uses the secret
  store.
- Moving an installed pack to a newer agent from the agent's page: it moves with a new version of the pack.
- Choosing an older commit of an agent to go back to from the app (`to` on the update takes one; the page offers the
  newest only).
- The settings in the database (they move with the pool's registry and the catalogue's decisions).
