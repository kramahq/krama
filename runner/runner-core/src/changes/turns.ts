import { randomUUID } from 'node:crypto';
import type { WorkspaceChanges } from '@kramahq/runner-protocol';
import { endsTurn, type ObservedState, type TurnStart } from './a2a-observe.js';
import type { Baseline, ChangeCapture } from './capture.js';
import type { ChangeUploader } from './uploader.js';

/** Where an agent works, as the runner knows it. */
export interface TurnWorkspace {
  runId: string;
  agentInstanceId: string;
  /** The folder on this machine. */
  dir: string;
  /** The id the protocol gives it (`shared`, or the agent's own directory name). */
  workspaceId: string;
}

type EndedBy = WorkspaceChanges['turn']['endedBy'];

interface Open {
  turnId: string;
  startedAt: string;
  ws: TurnWorkspace;
  messageId?: string;
  taskId?: string;
  baseline: Promise<Baseline | undefined>;
  /** A state that is not an end was seen: the agent is working on, so a response that stops does not end the turn. */
  working: boolean;
}

/** What the code that forwards an agent's answer uses to tell the tracker what it sees. */
export interface TurnHandle {
  /** A task state in an answer to this turn's own message. */
  observe(s: ObservedState): void;
  /** The answer to this turn's own message is complete (`aborted`: it was cut off). */
  responseEnded(aborted: boolean): void;
}

/**
 * Finds the turns of agents from the A2A traffic the runner forwards, and has the changes of each uploaded. A turn begins
 * when a message goes to an agent (the workspace is looked at first), and ends when the agent's answers show its task
 * finished or waiting for input, or, when they show neither, when the answer ends. A turn that is still open when the
 * next message arrives or the agent stops is ended then. It reads the traffic; it never changes it.
 */
export class TurnTracker {
  private readonly open = new Map<string, Open>();
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly o: {
      capture: ChangeCapture;
      uploader: ChangeUploader;
      /** `false`: the control plane does not take changes, so none are looked for. */
      wanted: () => boolean;
      /**
       * How long a message to an agent waits for its workspace to be looked at. A workspace that takes longer is looked at
       * in the background (what the agent changes meanwhile may show in this turn or the next). Default 15 s.
       */
      beginWaitMs?: number;
      now?: () => Date;
      onError?: (e: unknown, where: string) => void;
    },
  ) {}

  private now(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }

  /** A message is going to an agent. Looks at its workspace, then returns the handle for reading the answer. */
  async begin(ws: TurnWorkspace, start: TurnStart): Promise<TurnHandle | undefined> {
    if (!this.o.wanted()) return undefined;
    const prior = this.open.get(ws.agentInstanceId);
    if (prior) await this.end(prior, 'next_turn');
    const turn: Open = {
      turnId: `trn_${randomUUID().replaceAll('-', '')}`,
      startedAt: this.now(),
      ws,
      ...(start.messageId ? { messageId: start.messageId } : {}),
      ...(start.taskId ? { taskId: start.taskId } : {}),
      baseline: Promise.resolve(undefined),
      working: false,
    };
    turn.baseline = this.o.capture.begin(ws.dir).catch((e: unknown) => {
      this.o.onError?.(e, 'workspace changes: baseline');
      return undefined;
    });
    // The agent should not start before the workspace was looked at, but a very large one must not hold the message for long.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      turn.baseline,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.o.beginWaitMs ?? 15_000);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    this.open.set(ws.agentInstanceId, turn);
    return {
      observe: (s) => this.observe(turn, s, true),
      responseEnded: (aborted) => {
        if (aborted || this.open.get(ws.agentInstanceId) !== turn || turn.working) return;
        void this.end(turn, 'response_end');
      },
    };
  }

  /** A state in an answer to a request that is not a message (asking for the task, resubscribing). */
  observeAny(agentInstanceId: string, s: ObservedState): void {
    const turn = this.open.get(agentInstanceId);
    if (turn) this.observe(turn, s, false);
  }

  private observe(turn: Open, s: ObservedState, own: boolean): void {
    if (this.open.get(turn.ws.agentInstanceId) !== turn) return;
    if (!own && (!s.taskId || s.taskId !== turn.taskId)) return;
    if (own && s.taskId && !turn.taskId) turn.taskId = s.taskId;
    if (endsTurn(s.state)) void this.end(turn, 'task_state', s.state);
    else turn.working = true;
  }

  /**
   * The agent stopped (or was restarted): what it did so far is looked at once more. Returns nothing at all when the agent
   * has no open turn, so that stopping an agent that never had one takes no more time than before.
   */
  agentStopped(agentInstanceId: string): Promise<void> | undefined {
    const turn = this.open.get(agentInstanceId);
    return turn ? this.end(turn, 'agent_stopped') : undefined;
  }

  /** Ends every open turn and waits for every turn being looked at. Nothing (not even a tick) when there is none. */
  drain(): Promise<void> | undefined {
    if (this.open.size === 0 && this.pending.size === 0) return undefined;
    for (const turn of [...this.open.values()]) void this.end(turn, 'agent_stopped');
    return this.flush();
  }

  /** Waits for every turn that is being looked at. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private end(turn: Open, endedBy: EndedBy, state?: string): Promise<void> {
    if (this.open.get(turn.ws.agentInstanceId) !== turn) return Promise.resolve();
    this.open.delete(turn.ws.agentInstanceId);
    const endedAt = this.now();
    const job = (async () => {
      try {
        const baseline = await turn.baseline;
        if (!baseline) return;
        const r = await this.o.capture.finish(baseline, {
          runId: turn.ws.runId as `run_${string}`,
          agentInstanceId: turn.ws.agentInstanceId as `agt_${string}`,
          workspaceId: turn.ws.workspaceId,
          turn: {
            turnId: turn.turnId,
            startedAt: turn.startedAt,
            endedAt,
            ...(turn.messageId ? { messageId: turn.messageId } : {}),
            ...(turn.taskId ? { taskId: turn.taskId } : {}),
            ...(state ? { state } : {}),
            endedBy,
          },
        });
        if (r.draft) this.o.uploader.enqueue(r.draft);
        else if (r.reason === 'too_large')
          this.o.onError?.(
            new Error(
              'the workspace has too many files to follow, so its changes are not recorded',
            ),
            'workspace changes',
          );
      } catch (e) {
        this.o.onError?.(e, 'workspace changes');
      }
    })();
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
    return job;
  }
}
