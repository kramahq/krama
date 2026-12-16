# Hibernating runs that wait

A hosted run has a sandbox of its own (ADR-0035). An orchestrator spends much of its life waiting: for a person to
answer or approve, for a wake-up it set itself, for somebody to resume it. While it waits, the sandbox holds CPU,
memory and a place in the organisation's namespace and does nothing. This note says how a waiting run gives its sandbox
back and gets everything back when it carries on, and why each choice was made.

The parts: the rule and the states are pure (`src/domain/hibernation.ts`), the service keeps the record
(`src/application/hibernation-service.ts`), the work is behind one port (`src/ports/hibernation.ts`), which the server
implements over the runner hub, the provisioner's leases and the snapshot storage (`@kramahq/runner-hub`
`HubRunSandboxes`). The runner's half is the feature `run.snapshot` of the runner protocol (PROTOCOL.md 8.1).

## When a run is hibernated

A job (`run.hibernate`, on the one job queue of ADR-0031) looks at a run once it has waited for the organisation's
threshold. `decideHibernation` says yes only when all of this holds:

- **It waits for something outside it.** Its status is `awaiting_decision` (a question, an approval, a budget cap),
  `waiting` (asleep), `paused` or `blocked`. A queued run has no sandbox yet; an interrupted run has lost its agents
  already.
- **It has waited long enough.** The threshold is per organisation (default 30 minutes). The wait is measured from the
  run's `updatedAt`: a waiting run is not written, so that is when the wait began or later, never earlier. A sleeper
  that wakes within one more threshold is left alone.
- **It holds a sandbox that frees something**, whose runner is connected and offers `run.snapshot`. The in-process
  runner of a local install is shared and is never released. A runner on a person's own machine never offers the
  feature: its files are not the control plane's to hold.
- **All its agents are in that sandbox.** Placement is per agent, so a run may also have agents on a person's own
  machine. Releasing a run tells every runner of it that the run is no longer its own, which would stop those agents
  too; until a release can name one runner, such a run keeps its sandbox.
- **Nothing of the run is in flight.** The orchestrator is not in a turn (the executor is asked), no step is open
  (`queued`, `working`, `waiting_on_runner`, `input_required`), and no agent waits for approval on its machine. An open
  step whose remote task could be saved and carried on in a new process would not stand in the way; no wrapper can do
  that today (tasks live in the wrapper's memory), so the service never says a step is one.
- **No delivery is unknown while its agent runs.** A step whose send is `uncertain` may be with its agent, which may be
  working on it. That message is never sent again (ADR-0030), so the agent is not stopped either: stopping it would
  lose work that nothing could ask for again. Once that agent has stopped, the step protects nothing.
- **Every agent can continue, or the organisation chose otherwise** (below).

A reason that passes with time (`turn_in_flight`, `step_in_flight`, `uncertain_step`, `runner_away`, `not_yet`) is
looked at again one threshold later; a reason that does not is looked at when the run next begins to wait.

## What is saved, and where

- **The workspaces of the run**, whole: the shared one and each agent's own. The attached files under `inputs/` are
  left out; they are artifacts already and are placed again when an agent is started. Saving only what changed against
  a base (a git diff) is a later saving of bytes, not of correctness.
- **Each backend's session files**, for the agents whose backend can continue from them. Which folders those are is in
  the backend descriptor on the runner (`sessionState.paths`, each under `{home}` or `{agentDir}`); the control plane
  names agents, never paths, so it cannot ask a runner for an arbitrary folder.
- **Who the agents were**: instance id, definition, role, backend, and the A2A context of each one's conversation (the
  orchestrator's from the executor, a worker's from its last step). This stays on the run's record, not in the
  snapshot.

A part is one archive, written and read only by a runner. The control plane pulls it in ranges, checks its size and
sha256, and keeps it in the organisation's snapshot storage under `<run>/<sha256>`: addressed by content, so a part is
stored once, is verified when it is written and again by the runner that unpacks it, and is thrown away with its run
without touching another run's. The file-system store (`<home>/orgs/<org>/snapshots`) does not encrypt; the record says
so (`snapshot.encrypted`), and a store that encrypts at rest says the opposite. A snapshot is deleted as soon as its
run is back, or over.

Secrets are not saved: hosted agents get credentials per spawn from the broker, the saved folders are the ones a
descriptor lists and nothing beside them, and the agent's own config file (which can hold a token) is written afresh at
every start.

## The states, and stopping anywhere

A run keeps its status. Hibernation is about where its sandbox is, so it is a record beside the status
(`run.hibernation.state`), like the record of an absent runner:

```
(none) --begin--> hibernating --release--> hibernated --restore--> restoring --restored--> (none)
            \--abort--> (none)                                        (restore again from restoring)
any --discard--> (none)        when the run ends
```

Inside `hibernating` the service notes how far it got: `begun` (nothing touched), `quiesced` (agents stopped),
`captured` (every part in storage and on record). Each move is one transaction on the run record, made before or after
the work it stands for and never in the middle, and each piece of work is safe to repeat:

| Stopped                                 | Found on record            | What happens                                               |
| --------------------------------------- | -------------------------- | ---------------------------------------------------------- |
| before the agents were stopped          | `hibernating` / `begun`    | given up; the run carries on as it was                     |
| while parts were read and stored        | `hibernating` / `quiesced` | given up; what reached storage is not trusted and removed  |
| after `captured`, before the release    | `hibernating` / `captured` | release (the sandbox may be gone already), then hibernated |
| while a sandbox was asked for or filled | `restoring`                | the restore is started again; it ends the same             |
| after `restored`, before the delete     | none, parts in storage     | start-up removes what no hibernated run names              |

Saving is carried on only from `captured`. Before that the sandbox is the only complete copy, and after a server
restart it is gone (as for every hosted run today), so there is nothing to finish. A restore has no way back: once the
sandbox is released the snapshot is the only copy, and it is kept until the record says the run is back.

One run is worked on by one caller at a time (`HibernationQueue`; by default a queue per run in the process), and every write checks the version of
the run record. An attempt to save a run is named by its snapshot id: when the record is no longer that attempt's, the
attempt writes nothing more and does not release the sandbox. Several servers working on the same run need more than
that: one of them must own the attempt while it lasts. A deployment with several servers gives the service a queue that
runs the work on the server that owns the run and refuses it elsewhere.

## Never sending twice

Hibernation sends nothing to an agent and cancels nothing. The rule above keeps it away from anything in flight, and
two things keep that true at the edges:

- **A gate.** Nothing of a run starts while it is hibernated: the orchestrator runner asks `ensureAwake` before each
  turn, and the agent runtime asks it before it places any agent. The gate reads the record; a run being saved is
  waited for, a hibernated one is put back first. A run that cannot be put back blocks with the reason, and is tried
  again when a person resumes it. It is never started with an empty workspace, and a server that no longer makes
  sandboxes refuses to start it rather than run it somewhere without its files.
- **A turn that starts in the same moment wins.** The runner marks a turn as coming before it asks the gate, and the
  service asks for turns again after it has recorded `hibernating`. Whichever order the two happen in, either the gate
  sees the record and waits, or the service sees the turn and gives up before anything was touched.

After a restore a step that finished is still finished, and a step whose delivery was unknown is still unknown: asked
for again, each answers from the record.

## Leases and the old sandbox

Releasing a sandbox first tells the hub the run is no longer that runner's, so a `lease.renew` from it is answered
`released` and it stops the run's agents; only then is the provisioner asked to remove it. A sandbox the provisioner
cannot remove at that moment is left to its own sweep of what nothing holds; the run does not wait, because that
sandbox can no longer act for it. The new sandbox is a new runner, and the run is placed on it before anything is put
back.

## Quotas

A hibernated run **gives back its sandbox and keeps its place among the organisation's open runs**. The concurrent-run
limit counts work that is open, and a waiting run already counts ("pausing cannot be used to get round the limit").
If hibernating freed the slot, an answer could find the organisation at its limit and the run would queue behind newer
ones, which is not "it resumes when you answer". What it frees is what costs: sandbox time and the namespace's quota
of pods. Getting a sandbox back can still fail when the cluster is full; that is retried, then the run blocks with the
reason. Snapshots are not counted against the storage quota: they are the service's saving, bounded per run by
`maxSnapshotBytes`, and short-lived.

## Backends that cannot resume

`capabilities.resumableSessions` says a backend continues a conversation by `contextId` while its process lives. A
hibernation needs more: a new process, given the saved files, must continue it. A descriptor says so with
`sessionState.restorable`, which is `false` until it has been shown for that wrapper. None of the built-in wrappers
declares it yet (a wrapper keeps the link between a context and its session in memory), so today every agent counts as
one that cannot resume, and what happens is the organisation's choice:

- `keep` (default): a run with such an agent keeps its sandbox. Nothing changes for it.
- `restart`: the run is hibernated for its workspace. Afterwards that agent starts afresh under its own instance id
  (so its own files and its address are its own again). An orchestrator is told it is a new process and to read the
  run's state, exactly as after a server restart; when only workers are new, the orchestrator is told which, so it
  gives them what they need again. A worker that Krama itself speaks to (the relay) and that is sent a message in a
  conversation it had before is not handed a context it would silently not find: a new conversation starts, and the
  message begins with the fact that it was started afresh and what it finished in the old one. Finished work is on
  record and is not redone.

When a wrapper does persist its sessions, adding `sessionState` to its descriptor turns resuming on for it; nothing
else changes.

## What people see

A person reads: "Paused to save resources while it waits for you. Nothing was lost: it resumes automatically when you
answer." The run's status badge still says what it waits for. An administrator finds, under the run's details, the
state and since when, the snapshot's id, time, size, files, parts and place, whether the storage encrypts, the sandbox
that was released, and for each agent whether it continues its session or starts afresh.

## Policy

In the server's policy file, for the deployment and per organisation:

```json
{
  "hibernation": {
    "enabled": true,
    "afterMinutes": 30,
    "nonResumable": "keep",
    "maxSnapshotMb": 2048,
    "orgs": { "org_acme": { "afterMinutes": 10, "nonResumable": "restart" } }
  }
}
```

## Not built

- Suspend and resume of an agent-sandbox pod that keeps its volume (no upload, but the volume is held): a provisioner
  could offer it as a cheaper way to do the same two steps.
- Reading a hibernated run's workspace in the browser: the files are in the snapshot until the run is back.
- Saving an open step. It needs wrappers that keep tasks across a restart.
