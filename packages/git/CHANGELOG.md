# @kramahq/git

## 0.2.0

### Minor Changes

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

- 734d110: Per-organisation storage outside the database. Artifact bytes, audit and transcript blobs, installed packs, the agent pool and git mirrors and checkouts each live under `<home>/orgs/<orgId>/` (`artifacts`, `audit-blobs`, `packs`, `agent-pool`, `sources`), so identical content in two organisations is two files and a mirror is never shared (a private repository one organisation can fetch is never served to another). The transcript recorder is one per organisation, writing to that organisation's ledger and blobs. `FsArtifactRoot`, `FsAuditBlobsRoot`, `OrgSources`, `OrgTranscripts` and `perOrg` are the roots; the server drops its `singleOrg` wrappers, so `portsForOrg` works for any organisation it knows (`krama.orgs`) and answers `org_unavailable` for any other without making a directory for it. Packs and agent definitions that ship with the build stay shared and read-only. What an older server kept at `<home>/artifacts`, `audit-blobs`, `packs`, `agent-pool` and `sources` moves into `org_local`'s place at start-up (a rename, safe to run twice, with git work-tree links rewritten). The isolation contract suites now cover blobs, transcript and packs.

### Patch Changes

- Updated dependencies [deeaf88]
- Updated dependencies [a208a77]
- Updated dependencies [7893e8a]
- Updated dependencies [c4f0b0e]
- Updated dependencies [86756d9]
- Updated dependencies [656092b]
- Updated dependencies [596c5b5]
- Updated dependencies [981a26e]
- Updated dependencies [7c4940c]
- Updated dependencies [662779e]
- Updated dependencies [8e93198]
- Updated dependencies [117e152]
- Updated dependencies [76335ae]
- Updated dependencies [b7d6592]
- Updated dependencies [71e53d2]
- Updated dependencies [f8cfbe0]
- Updated dependencies [f8cfbe0]
- Updated dependencies [4622f7a]
- Updated dependencies [596c5b5]
- Updated dependencies [9b598bb]
- Updated dependencies [ecf2221]
- Updated dependencies [485e3c1]
- Updated dependencies [96f3213]
- Updated dependencies [734d110]
- Updated dependencies [844def6]
- Updated dependencies [44d5f87]
- Updated dependencies [8387cff]
- Updated dependencies [22de121]
- Updated dependencies [1a8e70a]
- Updated dependencies [d26503f]
- Updated dependencies [b44bc05]
- Updated dependencies [270dfdd]
- Updated dependencies [d1d4a12]
- Updated dependencies [9769346]
- Updated dependencies [c9728c7]
- Updated dependencies [275884c]
- Updated dependencies [ae06553]
- Updated dependencies [cc5a6a9]
- Updated dependencies [78d4dc7]
- Updated dependencies [68bcd4c]
- Updated dependencies [1dec7e7]
- Updated dependencies [84aec31]
- Updated dependencies [ba6b185]
- Updated dependencies [3606ebe]
- Updated dependencies [5788999]
- Updated dependencies [0ecb857]
- Updated dependencies [2a40006]
- Updated dependencies [c4f0b0e]
- Updated dependencies [b73ec05]
- Updated dependencies [c260312]
  - @kramahq/contract@0.4.0
  - @kramahq/engine@0.5.0

## 0.1.0

### Minor Changes

- 56526e6: New package: git for authored packs and agents. A safe `git` runner (no shell, no prompts, the person's own configuration, credentials removed from messages) and `Repo`: every save is a commit by the person on a draft branch with its own work tree, a revision is an immutable annotated tag `rev/<n>`, production is `main` and only moves forward to a revision, and rollback adds a commit and a new revision instead of rewriting history. A save that contains a credential is refused with the file and line named. Remote and installed sources come next.
- 2883451: Installed sources and the remote side. `Sources` keeps a bare mirror per remote, a read-only work tree per pinned commit and `lock.json` saying which commit each `repo@ref#dir` resolved to, so a pinned source works offline; an update is previewed as a diff and moves the pin only when asked. Tags are held to the commit they first named: a tag the remote moves is refused and reported. An allow-list of remotes and an optional signed-commit check apply before anything is pinned, and credentials in a URL never reach an error or an event. `resolveGit` gives the pack loader the agent directory and commit. `Repo.setRemote` and `Repo.push` send production, drafts and revisions with the person's own credentials, never forced, and report each ref git refuses.
- 90f521c: Install packs from git. The pack package turns a loaded pack into the catalogue entry (`toPack`), lists what it asks a person to allow (`permissionSurface`: MCP servers, hosts, secrets, scripts, loosened sandboxes, memory) and what an update would change (`diffLoads`). `Sources` can look at a source without pinning it (`peek`), load an exact commit (`at`), and snapshot and restore pins. The server gets a pack manager: preview, install against the previewed digest, update with a diff, rollback that puts every pinned agent back, enable, disable and uninstall, kept in a registry that survives a restart.

### Patch Changes

- Updated dependencies [720b872]
- Updated dependencies [25ea47f]
- Updated dependencies [c66ef1d]
- Updated dependencies [1a4d17f]
- Updated dependencies [5591c50]
- Updated dependencies [3784a7b]
- Updated dependencies [4bf5632]
- Updated dependencies [3ffd71b]
  - @kramahq/contract@0.3.0
  - @kramahq/engine@0.4.0
