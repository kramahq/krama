# Tool catalogue: design of the first version

Issue #141. Read with ADR-0039 (Krama's own tools are MCP over HTTP). This note says how the first version is built, what
it leaves out, and what was settled on the open questions. The decisions that were already made are not repeated here:
a pack is self-contained, the catalogue is an authoring aid and not a gateway, an agent's config holds only variables for
Krama's own tools, and nothing is allowed by being listed.

## 1. What it is, in one paragraph

A list of tool descriptions per organisation. A description is written once. From it Krama produces the entry each
backend reads, the approval an agent gets, an answer to "can it run here", and the list of agents that have it. Choosing
a tool for an agent writes the whole entry into the agent's own config. Nothing reads the catalogue when an agent runs,
and the server never starts, calls or relays a third-party tool.

## 2. Data model

One description (`toolDefinition`, `packages/contract/src/schemas/tools.ts`):

| Field                                              | Meaning                                                                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `name`, `purpose`, `description`, `purposes` | What a person reads and searches. Data written by an author, never an instruction.                                                |
| `version`                                          | Pinned. A package tool carries it in its arguments (`pkg@1.2.3`); ranges and `latest` are refused.                                |
| `runs`                                             | `server` (Krama serves it), `agent` (started on the agent's machine), `remote` (someone else's host).                             |
| `server`                                           | `stdio` (`command`, `args`, `env`) or `http` (`url`, `transport`, `headers`). Secrets appear only as `${NAME}`.                   |
| `needs`                                            | `secrets` (variable, description, required), `hosts`, `anyHost`, `files`, `runtime` (`node` major, `binaries`), `os`, `prebaked`. |
| `risk`, `riskNote`                                 | `read` (only reads), `write` (can change things), `send` (can send data to a place the organisation does not choose).             |

Three origins. `krama`: Krama's own, required, always in use. `reviewed`: ships with Krama, the same for everyone, defined
in code (`apps/server/src/tools/shipped.ts`). `org`: added by an organisation.

Stored per organisation (table `tool_catalogue`, row-level security like every tenant table): only the organisation's
**decision** about a tool, and the description of each tool it added.

```
row = { id, definition?  (latest description, org tools only),
        status: candidate | allowed | blocked,
        pinned?  (the description that was allowed),
        approval?: 'ask', addedBy, allowedBy, allowedAt, updatedAt }
```

Allowing pins the description as it is at that moment. What is written into agents is always the pinned one. A newer
description (a new Krama release for a reviewed tool, an edit for an org tool) shows as an `update` with the hosts and
secrets it newly asks for and whether its risk rose, and is used only after someone allows again. A reviewed tool is a
candidate in each organisation until an administrator there allows it. An administrator who adds a tool may allow it in the
same step (`allow` on `POST /tools`): they have just declared what it reaches. The chain still gets both entries.

## 3. How a tool declares what it needs, and its risk

In the description, by whoever adds it: Krama's maintainers for the reviewed set (checked against the package and its
documentation at the pinned version), an administrator for an org tool. Adding a package always adds `npx` and the
registry host; adding a server reads the host from its address and refuses an address that holds a user name, a
password or a query. A token is named as a variable.

Approval is derived, not chosen (`approvalOf`): `read` may run unattended; `write` and `send` ask a person. An
organisation may make a reading tool ask as well. It cannot make a changing tool run unattended: the stricter wins.
Krama's own tools are not gated by the backend a second time, because the server checks each of their calls itself.

## 4. One description, every backend

`renderServer` in `packages/engine/src/domain/tool-catalogue.ts` is the one function that writes an entry.
`mcpEntryFor` (Krama's own `krama` entry) now calls it too, as ADR-0039 decision 8 asks. The shapes are the wrappers'
published `agent-config.schema.json`, which allows no extra keys on an entry:

| Backend             | Package tool                                  | Server at an address               | Approval per tool                                                        |
| ------------------- | --------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------ |
| Claude, Antigravity | `stdio`: `command`, `args`, `env`             | `http`: `url`, `headers`           | none                                                                     |
| Codex               | the same                                      | the same                           | `defaultToolsApprovalMode`: `approve` if unattended, `prompt` if it asks |
| Copilot             | the same                                      | `http`, or `sse` for an SSE server | none                                                                     |
| OpenCode            | `local`: `command` as one list, `environment` | `remote`: `url`, `headers`         | none                                                                     |

Where a backend has no approval setting for one tool, the rendered answer says so in `notes`. It is not papered over.

Because an entry allows no extra keys, provenance cannot live inside it. This version keeps none in the pack. "Where
used" and "which version" are read from the agent's own entry (`matchTool`): a package tool by its package name, a server
by its address, Krama's own by its reserved name. That also works for a pack that came from another instance.

## 5. Can it run here

`canRun(definition, place)` answers `yes`, `no` or `unknown` with reasons, from what is already known. Nothing is
started or probed.

- **This server**: its Node major version, its operating system, and whether each needed program is on its path.
- **A runner machine**: the operating system the runner reported. A runner does not report its programs, so Node and
  `npx` are `unknown`, with what to look at named.
- **Hosted sandbox**: a package tool is `no` unless `prebaked`; a server at an address is `unknown`, naming the hosts
  the sandbox must be let out to.

## 6. HTTP API

The web app and the builder agent use the same routes (`/api/v1`).

| Route                           | Who    | What                                                                                                                       |
| ------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /tools?q=&status=&origin=` | viewer | List and search by purpose. An empty answer means no tool fits.                                                            |
| `GET /tools/{id}`               | viewer | One tool, with `places` (can it run here) and `usedBy`.                                                                    |
| `POST /tools`                   | admin  | Add from a source: a package at an exact version, or a server at an address. Result: a candidate, or allowed with `allow`. |
| `PATCH /tools/{id}`             | admin  | `status` (allow, block, back to candidate), `approval`, `definition` (a new description of an org tool).                   |
| `DELETE /tools/{id}`            | admin  | Remove an org tool. Reviewed tools are blocked, not removed. Krama's own: neither.                                         |
| `POST /tools/{id}/render`       | author | The entry for one backend, the secrets to bind, the approval, notes. Only for an allowed tool.                             |

In the Studio, `{ op: 'useTool', agent, tool }` on `POST /studio/packs/{name}/changes` writes that entry into the agent
for the backend it runs on. A tool that is blocked shows on each agent that has it as the Studio issue `tool_blocked`.
Audit kinds on the organisation's control chain: `tool.added`, `tool.allowed`, `tool.unallowed`, `tool.blocked`,
`tool.updated`, `tool.approval_set`, `tool.removed`, each against the person, with hosts and secret names and never a
value.

## 7. Open questions

**Does the wrapper expand a variable inside a URL?** Checked in the wrapper's config loaders: no, not everywhere.
Every wrapper expands `${VAR}` in arguments, `env`, `headers` and `url` (in `url` since a2a-claude 1.5.0, a2a-codex 2.4.0,
a2a-copilot 3.3.0 and a2a-opencode 2.4.0; URL-encoded in the query string). Krama installs these
versions, so a key can be part of an address in a pack.

**Does the pack YAML need its own base-endpoint field?** Recommendation: no. The instance setting decides, so an imported
pack needs nothing rewritten. Not built in this version.

**How is risk declared, and by whom?** By the person who adds the tool, and it is their signature that counts: the
audit records who allowed which hosts, secrets and risk. For the reviewed set Krama's maintainers declare it at a pinned
version. Where a server can enforce reading only (a read-only flag), the reviewed entry should use it. Checking a
declaration against the server's own tool annotations is deferred.

**How is a tool checked on a runner?** Section 5. Deferred: the runner reporting its Node version and programs in its
hello, which would turn `unknown` into `yes` or `no`. That is a change to the runner link, which this work did not touch.

**Third-party tools in a hosted sandbox.** Prepared ahead of time: `prebaked` on the description, set only for tools
that are in the sandbox image. No reviewed tool is prebaked today, so each correctly answers `no` there. Mirroring a
registry is deferred.

**What is recorded of calls to tools Krama does not serve?** Unchanged: what the agent's own events carry
(ADR-0039, consequences). Not built here.

**How are updates found, and who is told?** For reviewed tools, with a Krama release. For org tools, when an
administrator enters a new description. Both show as an update on the tool until allowed again. Polling a registry and
notifying people are deferred.

**What does a person see when a tool a pack needs has been blocked?** The Studio issue `tool_blocked` on each agent,
and the tool's page lists those agents. Stopping a run of an already published pack is deferred.

**Skills and the agent pool.** Deferred, with a recommendation: keep both out of this table. Skills have the same
questions (trust, version, where used) and could reuse the allow, pin and update model, but they are files in a pack
and not an entry rendered per backend. The agent pool (ADR-0019) already has install, consent and update.

## 8. Not in this version

- Enforcing "ask" at run time on backends that have no approval setting for one tool. Only Codex has one.
- An organisation setting for what is allowed by default and for who may add tools (today: administrators).
- Adding from a public registry entry by name. A package or an address is typed in.
- The `krama-studio` entry: listed when that server exists (ADR-0039 is proposed).
- Provenance metadata in the pack, and "update available" shown on an agent in the Studio.
- The entry adapts to Windows only when the caller says the agent's machine runs it (`os: windows` on
  `POST /tools/{id}/render`, the "Windows machine" choice on the tool page): a command shim (`npx`, `npm`, `pnpm`,
  `yarn`) is then written as `cmd /c npx ...`. The Studio's own writes do not know the machine and use the plain form.
