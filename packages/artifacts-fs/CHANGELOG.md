# @kramahq/artifacts-fs

## 0.2.0

### Minor Changes

- 71e53d2: Hibernate hosted runs that wait. A run that has waited for a person (a decision, a sleep, a pause or a block) longer than its organisation's threshold, with nothing of it in flight, has its workspaces and its agents' session files saved to the organisation's snapshot storage and its sandbox released. It keeps its status and its place among the organisation's open runs. When it carries on, a new sandbox is filled from the snapshot before anything of the run is started, and its agents come back under their instance ids. Nothing is sent to an agent twice: a run is never hibernated under a turn, an open step, or a message whose delivery is unknown while its agent runs.

  - `Run.hibernation` says where the sandbox is (`hibernating`, `hibernated`, `restoring`) with the snapshot's size, place and time and what each agent does afterwards; the events `run.hibernating`, `run.hibernated`, `run.restoring` and `run.restored` follow it.
  - The runner protocol gains the feature `run.snapshot` (`run.snapshot`, `snapshot.read`, `run.restore`, `snapshot.fetch`). Only a hosted runner offers it. Version 1 is unchanged for runners that do not.
  - A backend descriptor may list its session folders and say whether a new process continues from them (`sessionState`). A backend that does not counts as one that cannot resume: by policy its run keeps its sandbox (`keep`, the default) or is hibernated and that agent starts afresh and is told so (`restart`).
  - The policy file takes `hibernation` (`enabled`, `afterMinutes`, `nonResumable`, `maxSnapshotMb`), for the deployment and per organisation under `orgs`.
  - The run page says "Paused to save resources while it waits for you"; the run's details show the snapshot and the backends.

- 734d110: Per-organisation storage outside the database. Artifact bytes, audit and transcript blobs, installed packs, the agent pool and git mirrors and checkouts each live under `<home>/orgs/<orgId>/` (`artifacts`, `audit-blobs`, `packs`, `agent-pool`, `sources`), so identical content in two organisations is two files and a mirror is never shared (a private repository one organisation can fetch is never served to another). The transcript recorder is one per organisation, writing to that organisation's ledger and blobs. `FsArtifactRoot`, `FsAuditBlobsRoot`, `OrgSources`, `OrgTranscripts` and `perOrg` are the roots; the server drops its `singleOrg` wrappers, so `portsForOrg` works for any organisation it knows (`krama.orgs`) and answers `org_unavailable` for any other without making a directory for it. Packs and agent definitions that ship with the build stay shared and read-only. What an older server kept at `<home>/artifacts`, `audit-blobs`, `packs`, `agent-pool` and `sources` moves into `org_local`'s place at start-up (a rename, safe to run twice, with git work-tree links rewritten). The isolation contract suites now cover blobs, transcript and packs.
- 270dfdd: A run can now take files. Upload one with `POST /artifacts` (the file is the request body, streamed to the artifact store), pass its id in `input.attachments`, and every agent of the run finds it under `inputs/` in the shared workspace or fetches it with the new `attachments_list` and `attachment_url` tools. `krama run <pack> --attach <file>` uploads and attaches in one step, the server takes `--max-upload-mb`, `--max-attachments-mb` and `--attachments workspace|reference|both`, and served files are now sandboxed so an uploaded HTML or SVG file can never run in the app's origin.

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

## 0.1.3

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

## 0.1.2

### Patch Changes

- Updated dependencies [55fa219]
  - @kramahq/engine@0.3.0
  - @kramahq/contract@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies [bfcfd89]
- Updated dependencies [5b37459]
  - @kramahq/engine@0.2.0

## 0.1.0

### Minor Changes

- 584cc6c: Add the file-backed artifact store: content-addressed blobs, atomic writes with Windows rename retry, versions and supersede, size cap and byte-range reads that touch only the requested slice.

### Patch Changes

- Updated dependencies [3d8d119]
- Updated dependencies [28c8667]
- Updated dependencies [c8f636f]
- Updated dependencies [41efae5]
- Updated dependencies [d3b87dd]
- Updated dependencies [a473487]
- Updated dependencies [4a894c6]
- Updated dependencies [eadcf8e]
- Updated dependencies [4d0036f]
- Updated dependencies [31058b0]
- Updated dependencies [4b47415]
- Updated dependencies [1d5902a]
- Updated dependencies [f87c1bb]
- Updated dependencies [d3bbcb3]
- Updated dependencies [08c9997]
- Updated dependencies [171a192]
- Updated dependencies [8301655]
- Updated dependencies [0c9b7b2]
- Updated dependencies [195e3b8]
  - @kramahq/contract@0.1.0
  - @kramahq/engine@0.1.0
