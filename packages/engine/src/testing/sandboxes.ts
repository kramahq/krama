import { createHash } from 'node:crypto';
import {
  SnapshotError,
  type AgentRuntime,
  type RunSandbox,
  type RunSandboxes,
  type SandboxAgent,
  type SnapshotRequest,
  type StoredSnapshot,
} from '../ports/index.js';

type Op = 'quiesce' | 'snapshot' | 'release' | 'acquire' | 'restore' | 'discard';

interface FakeSandbox {
  runnerId: string;
  provisioner: string;
  releasable: boolean;
  connected: boolean;
  snapshots: boolean;
  agents: SandboxAgent[];
  /** What is in its workspace and session folders, by path. */
  files: Map<string, string>;
}

/**
 * In-memory sandboxes for tests (ADR-0035): each run has a sandbox with files in it, a snapshot copies them into a
 * "storage", a release throws the sandbox away, and a restore copies them into a new one. A test can make any step fail
 * once, or hang for ever (`hang`), which is how a server that stops in the middle is played: the first engine never
 * returns, and a second engine over the same store carries on.
 */
export class FakeRunSandboxes implements RunSandboxes {
  /** Every call, in order: `snapshot:run_1`. */
  readonly calls: string[] = [];
  readonly live = new Map<string, FakeSandbox>();
  readonly storage = new Map<string, { snapshot: StoredSnapshot; files: Map<string, string> }>();
  private readonly failures = new Map<Op, Error[]>();
  private readonly hanging = new Set<Op>();
  private readonly hangingAfter = new Set<Op>();
  private readonly held = new Map<Op, Promise<void>>();
  private n = 0;

  constructor(private readonly runtime?: AgentRuntime) {}

  /** Gives a run a sandbox with these agents and files. */
  give(
    runId: string,
    o: {
      agents?: (Partial<SandboxAgent> & { id: string })[];
      files?: Record<string, string>;
      releasable?: boolean;
      snapshots?: boolean;
      connected?: boolean;
      provisioner?: string;
    } = {},
  ): FakeSandbox {
    const box: FakeSandbox = {
      runnerId: `rnr_h_${++this.n}`,
      provisioner: o.provisioner ?? 'docker',
      releasable: o.releasable ?? true,
      connected: o.connected ?? true,
      snapshots: o.snapshots ?? true,
      agents: (o.agents ?? []).map((a) => ({
        definitionId: a.role ?? 'agent',
        role: 'agent',
        backend: 'a2a',
        restorable: true,
        ...a,
      })),
      files: new Map(Object.entries(o.files ?? {})),
    };
    this.live.set(runId, box);
    return box;
  }

  /** The next call of `op` fails with `error`. */
  fail(op: Op, error: Error = new SnapshotError('failed', `${op} failed`)): void {
    this.failures.set(op, [...(this.failures.get(op) ?? []), error]);
  }

  /**
   * From now on a call of `op` never returns: the process is taken to have stopped there, before the step did anything
   * (`before`, the default) or right after it did its work (`after`).
   */
  hang(op: Op, when: 'before' | 'after' = 'before'): void {
    (when === 'after' ? this.hangingAfter : this.hanging).add(op);
  }

  /**
   * The next call of `op` does its work and then waits until the returned function is called: a test changes the world
   * in between.
   */
  holdAfter(op: Op): () => void {
    let release!: () => void;
    this.held.set(op, new Promise<void>((r) => (release = r)));
    return release;
  }

  /** Calls return again (a new process is at work). */
  unhang(): void {
    this.hanging.clear();
    this.hangingAfter.clear();
  }

  /** What a server restart does to hosted sandboxes: all of them are gone. */
  loseAll(): void {
    this.live.clear();
    this.unhang();
  }

  private async after(op: Op): Promise<void> {
    const held = this.held.get(op);
    if (held) {
      this.held.delete(op);
      await held;
    }
    if (this.hangingAfter.has(op)) await new Promise<never>(() => undefined);
  }

  filesOf(runId: string): Record<string, string> | undefined {
    const box = this.live.get(runId);
    return box ? Object.fromEntries(box.files) : undefined;
  }

  private async step(op: Op, runId: string): Promise<void> {
    this.calls.push(`${op}:${runId}`);
    if (this.hanging.has(op)) await new Promise<never>(() => undefined);
    const next = this.failures.get(op)?.shift();
    if (next) throw next;
  }

  async of(runId: string): Promise<RunSandbox | undefined> {
    const box = this.live.get(runId);
    if (!box) return undefined;
    return {
      runnerId: box.runnerId,
      provisioner: box.provisioner,
      releasable: box.releasable,
      connected: box.connected,
      snapshots: box.snapshots,
      agents: box.agents.map((a) => ({ ...a })),
    };
  }

  async quiesce(runId: string): Promise<string[]> {
    await this.step('quiesce', runId);
    const box = this.live.get(runId);
    if (!box) return [];
    const ids = box.agents.map((a) => a.id);
    for (const id of ids) await this.runtime?.stop(id);
    box.agents = [];
    return ids;
  }

  async snapshot(runId: string, request: SnapshotRequest): Promise<StoredSnapshot> {
    await this.step('snapshot', runId);
    const had = this.storage.get(runId);
    if (had?.snapshot.id === request.snapshotId) return had.snapshot;
    const box = this.live.get(runId);
    if (!box) throw new SnapshotError('unavailable', `Run ${runId} has no sandbox`);
    const text = JSON.stringify([...box.files].sort());
    if (text.length > request.maxBytes)
      throw new SnapshotError('too_large', 'The run is larger than the limit for a snapshot.');
    const snapshot: StoredSnapshot = {
      id: request.snapshotId,
      takenAt: '2026-10-03T09:00:00.000Z',
      location: `memory://snapshots/${runId}`,
      encrypted: false,
      parts: [
        {
          id: 'workspace.shared',
          kind: 'workspace',
          bytes: text.length,
          files: box.files.size,
          sha256: createHash('sha256').update(text).digest('hex'),
        },
      ],
    };
    this.storage.set(runId, { snapshot, files: new Map(box.files) });
    await this.after('snapshot');
    return snapshot;
  }

  async holds(runId: string, snapshot: StoredSnapshot): Promise<boolean> {
    return this.storage.get(runId)?.snapshot.id === snapshot.id;
  }

  async release(runId: string): Promise<void> {
    await this.step('release', runId);
    this.live.delete(runId);
    await this.after('release');
  }

  async acquire(runId: string): Promise<{ runnerId: string; provisioner: string }> {
    await this.step('acquire', runId);
    const box = this.live.get(runId) ?? this.give(runId);
    return { runnerId: box.runnerId, provisioner: box.provisioner };
  }

  async restore(runId: string, snapshot: StoredSnapshot): Promise<void> {
    await this.step('restore', runId);
    const kept = this.storage.get(runId);
    if (!kept || kept.snapshot.id !== snapshot.id)
      throw new SnapshotError('failed', 'The snapshot is no longer in storage');
    const box = this.live.get(runId);
    if (!box) throw new SnapshotError('unavailable', `Run ${runId} has no sandbox`);
    box.files = new Map(kept.files);
    await this.after('restore');
  }

  async discard(runId: string): Promise<void> {
    await this.step('discard', runId);
    this.storage.delete(runId);
  }

  async stored(): Promise<string[]> {
    return [...this.storage.keys()];
  }
}
