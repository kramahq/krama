# The official source: design

Read with `docs/agent-catalogue-design.md` (the reviewed agents) and `docs/agent-home-design.md` (the git home). Nothing
decided there is repeated: git is the source of truth, a pack names exactly what runs, nothing installs without a
preview of exactly that digest and a person's consent.

## 1. What it is

The reviewed agents and the built-in packs live in **one open repository**, `kramahq/krama-packs`. Krama refers to it
as its **official source**: one repository URL and one pinned commit. Only the owner changes that repository, through
reviewed pull requests. Anyone may fork it and point their own Krama at the fork.

Both things that ship with Krama resolve from that one setting, and from nowhere else:

- a **reviewed agent** is written into a pack as `<url>@<sha>#agents/<id>/<backend>`;
- a **built-in pack** is every pack in the repository at that commit, shown in the Packs catalogue as _Official_ and
  installed from `<url>@<sha>#<dir>`.

The code is `apps/server/src/official-source.ts`. There is no second constant: `REVIEWED_AGENTS_REPO` and
`REVIEWED_AGENTS_SHA` are gone, and `reviewedAgents(source)` takes the official source.

## 2. Configuration

| Where            | Setting                                                             |
| ---------------- | ------------------------------------------------------------------- |
| built-in default | `https://github.com/kramahq/krama-packs.git` at the release's pin   |
| `policy.json`    | `"officialSource": { "url": "...", "sha": "<40 hex>" }` or `false`  |
| environment      | `KRAMA_OFFICIAL_SOURCE=<url>` or `off`, `KRAMA_OFFICIAL_SOURCE_SHA` |
| command line     | `--official-source <url>` or `off`, `--official-source-sha <sha>`   |

Later layers win field by field, as every other policy setting does. Rules:

- The pin is a **full commit SHA**. A branch or a tag is refused at start-up: the official packs never follow a branch
  head, and an update is always a person moving the pin.
- Changing only the URL keeps the release's commit. A fork carries the upstream commits, so it works as is; a fork that
  has moved on sets its own commit too.
- The address is `https://`, `ssh://`, `git@host:path`, or `file://` (an operator's local mirror). It holds no
  password.
- `off` (or `false`) shows no official packs and fetches nothing, for an air-gapped server. Reviewed agents keep the
  release's pin, so a pack that names one still names an exact commit.
- The official source is added to the trusted and the allowed sources of the server, because the operator chose it.
  Trusted only means the source itself is not one more thing to consent to; every permission a pack asks for still is.

`GET /settings` is unchanged. The startup line prints `Official source: <url>@<sha12>`.

## 3. Discovering the packs

A pack is **any top-level directory of the repository, at the pinned commit, that holds a `krama-pack.yaml`**. No index
file: a directory listing cannot drift from what is there, needs no second review, and works at the commit already
pinned. `agents/` holds no `krama-pack.yaml` and is not a pack. Today that is `aws-aidlc`, `deck`, `sdlc` and `tech-debt`.

The server reads the repository once per organisation (each has its own mirror, ADR-0036) the first time the catalogue
is listed, from the mirror afterwards, and keeps the result for that commit. Listing a pack reads only its file and its
inline configs: agents it takes from another repository are fetched by the preview, not by the list. If the fetch fails
(offline), the catalogue shows what is installed, and tries again a minute later.

## 4. In the catalogue

`Pack.official` is new and optional: `{ url, sha }`, the official source a pack belongs to and the commit it is pinned
at. It is set on every pack whose source is the official repository.

- **Not installed**: listed with status `available`. `GET /packs` and `GET /packs/{id}` show it; the engine's pack port
  does not, so a run can never start on a pack nobody installed.
- **Install** is the existing flow: `POST /packs/preview` with `<url>@<sha>#<dir>`, then `POST /packs` with the previewed
  digest and the consent. The UI opens the review straight away and lists every permission; one button allows those
  listed and installs.
- **Installed at an older commit** than the pin: status `update_available`. "Check for updates" previews the pinned
  commit with the existing diff; applying it is the existing update. Nothing moves until a person applies it.

The UI shows an _Official_ badge on the card and on the detail page. Where official packs come from (the repository and
the commit) is under _More options_ on the Packs page, for administrators.

## 5. Read-only

Krama never writes to the official source:

- The git home refuses a repository whose address is the configured official source or `kramahq/krama-packs` (the
  upstream, even when a fork is the official source), compared as `host/owner/repo`.
- A push of the git home to such an address is refused before git runs, for a repository saved before this rule.
- A Studio pack's remote may not be the official source, and is not pushed there.

## 6. Moving the pin (the owner)

1. Change the reviewed agents' definitions in `apps/server/src/agents/shipped.ts`, if they changed, and render them into
   a checkout of `krama-packs`:
   `KRAMA_AGENTS_DIR=../krama-packs KRAMA_AGENTS_WRITE=1 pnpm --filter @kramahq/server test agent-catalogue`.
2. Open a pull request in `krama-packs`; it is reviewed and merged there.
3. Set `OFFICIAL_SOURCE_SHA` in `apps/server/src/official-source.ts` to the merge commit, in a pull request to Krama.
4. CI's drift check: `KRAMA_AGENTS_DIR=<checkout of krama-packs at that commit> pnpm --filter @kramahq/server test
agent-catalogue` fails if a rendered agent differs from the files, if the pinned commit is not in the checkout, or
   if the checkout's packs do not load.

A server keeps the pin of the release it runs; an operator may set a newer one with `KRAMA_OFFICIAL_SOURCE_SHA`.

## 7. Protecting the repository (the owner's job; Krama changes no GitHub setting)

On `kramahq/krama-packs`, a branch protection rule (or ruleset) for `main`:

- Require a pull request before merging, with **1 approving review**, **review from Code Owners** (`CODEOWNERS`: `*
@shashikanth-gs`), dismiss stale approvals on new commits, and approval of the most recent push.
- Require status checks to pass (the repository's CI), and the branch to be up to date.
- Require conversation resolution and linear history.
- **Do not allow force pushes** and **do not allow deletions**.
- Do not allow bypassing the rules, administrators included ("Include administrators" / no bypass list).
- Restrict who can push to `main` to nobody but the merge of a pull request; restrict tag creation to the owner
  (`v*`), if releases are tagged.
- Repository settings: Actions with read-only `GITHUB_TOKEN` by default; forks may open pull requests, workflows from
  first-time contributors need approval.
