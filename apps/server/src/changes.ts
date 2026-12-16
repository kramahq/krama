import type { Step } from '@kramahq/contract';
import { WORKSPACE_CHANGES_KIND } from '@kramahq/contract';
import type { Ports } from '@kramahq/engine';
import type { WorkspaceChanges } from '@kramahq/runner-protocol';

/** The `sourceEventId` of a turn's record: a report sent again (after a drop) is the same record, written once. */
export const changesEventId = (agentInstanceId: string, turnId: string): string =>
  `changes:${agentInstanceId}:${turnId}`;

/**
 * Which step an agent turn belonged to. The runner knows the A2A message it was sent and the task it ran as; a step
 * records both. Failing those, the step of that agent that was running when the turn began. `undefined` when none fits (a
 * turn the engine did not start, such as an agent asked directly).
 */
export function stepOfTurn(
  steps: readonly Step[],
  agentInstanceId: string,
  turn: Pick<WorkspaceChanges['turn'], 'messageId' | 'taskId' | 'startedAt' | 'endedAt'>,
): Step | undefined {
  const mine = steps.filter((s) => s.agent.id === agentInstanceId);
  if (turn.messageId) {
    const s = mine.find((x) => x.a2a.messageId === turn.messageId);
    if (s) return s;
  }
  if (turn.taskId) {
    const s = mine.find((x) => x.a2a.taskId === turn.taskId);
    if (s) return s;
  }
  const at = Date.parse(turn.startedAt);
  const end = Date.parse(turn.endedAt);
  const running = mine
    .filter((s) => {
      const from = s.startedAt ? Date.parse(s.startedAt) : undefined;
      if (from === undefined || from > end) return false;
      return s.endedAt === undefined || Date.parse(s.endedAt) >= at;
    })
    .sort((a, b) => Date.parse(b.startedAt!) - Date.parse(a.startedAt!));
  return running[0];
}

export interface WorkspaceChangesSink {
  /** Keeps one uploaded body for an organisation, under the hash of its bytes. */
  store(o: {
    orgId: string;
    runId: string;
    sha256: string;
    bytes: Uint8Array;
    mediaType: string;
  }): Promise<'created' | 'exists'>;
  /** Writes a turn's changes to the run's transcript, in the organisation that owns the run. */
  record(o: { orgId: string; runnerId: string; changes: WorkspaceChanges }): Promise<void>;
}

/**
 * Where what runners upload of agent turns is kept (ADR-0013, ADR-0035 "Data"): bodies by hash in the audit blob store of
 * the organisation the runner's agent works for, and each turn as a `workspace.changes` record in the run's transcript
 * chain in that organisation's ledger, tied to the step it belonged to. Nothing is read from the runner's claims beyond
 * the facts of the turn: the organisation, the run and the agent were checked against the hub's own record, and the run
 * must be one of that organisation's.
 */
export function workspaceChangesSink(o: {
  portsOf: (orgId: string) => Ports | undefined;
  onError?: (e: unknown, where: string) => void;
}): WorkspaceChangesSink {
  return {
    async store({ orgId, runId, sha256, bytes, mediaType }) {
      const blobs = o.portsOf(orgId)?.auditBlobs;
      if (!blobs) throw new Error('this server keeps no blob store');
      // A body is only kept for a run of this organisation.
      if (!(await o.portsOf(orgId)!.store.runs.get(runId))) throw new Error('no such run');
      if (await blobs.has(sha256)) return 'exists';
      const ref = await blobs.put(bytes, mediaType);
      if (ref.sha256 !== sha256) throw new Error('the stored body does not match its hash');
      return 'created';
    },

    async record({ orgId, runnerId, changes }) {
      const ports = o.portsOf(orgId);
      try {
        if (!ports?.transcript) return;
        if (!(await ports.store.runs.get(changes.runId))) {
          o.onError?.(
            new Error(`workspace changes for an unknown run: ${changes.runId}`),
            'changes',
          );
          return;
        }
        const step = stepOfTurn(
          await ports.store.steps.listByRun(changes.runId),
          changes.agentInstanceId,
          changes.turn,
        );
        await ports.transcript.record({
          runId: changes.runId,
          actor: {
            type: 'agent',
            id: changes.agentInstanceId,
            instanceId: changes.agentInstanceId,
            ...(step ? { role: step.agent.role } : {}),
          },
          kind: WORKSPACE_CHANGES_KIND,
          source: 'system',
          sourceEventId: changesEventId(changes.agentInstanceId, changes.turn.turnId),
          ...(step ? { phaseId: step.phaseId, stepId: step.id } : {}),
          payload: { runnerId, ...changes },
        });
      } catch (e) {
        o.onError?.(e, 'changes');
      }
    },
  };
}
