import {
  SnapshotError,
  type OrgScoped,
  type RunSandbox,
  type RunSandboxes,
  type RunnerLease,
  type SnapshotBlobs,
  type SnapshotRequest,
  type StoredSnapshot,
} from '@kramahq/engine';
import type { OrgId } from '@kramahq/contract';
import { ControlRequestError } from '@kramahq/runner-link';
import { RUN_SNAPSHOT_FEATURE, type SnapshotPart } from '@kramahq/runner-protocol';
import { RunnerUnavailableError, type RunnerHub } from './hub.js';
import type { RemoteAgentRuntime } from './remote-runtime.js';

/** Who holds the sandboxes of runs: the server's own keeper of provisioner leases. */
export interface SandboxLeases {
  /** The sandbox a run holds, if a provisioner made one for it. */
  leaseOf(runId: string): Promise<RunnerLease | undefined>;
  /** Gives the run a sandbox (one that is there is kept) and resolves when its runner is connected. */
  acquire(runId: string, orgId?: string): Promise<void>;
  /** Removes the run's sandbox. One that is gone is not an error. */
  release(runId: string, reason?: string): Promise<void>;
}

export interface HubRunSandboxesOptions {
  hub: RunnerHub;
  runtime: RemoteAgentRuntime;
  leases: SandboxLeases;
  /** Each organisation's snapshot storage. */
  blobs: OrgScoped<SnapshotBlobs>;
  /**
   * Whether a new process of a backend continues a conversation from its saved session files: the descriptor says
   * `sessionState.restorable`, and it resumes sessions at all.
   */
  restorable: (backend: string) => boolean;
  /** How long a runner may take to save a run, or to put one back. Default 15 minutes. */
  snapshotTimeoutMs?: number;
  /** The size of the pieces a part is read in. Default 256 KiB (the protocol's default; at most 512 KiB). */
  chunkBytes?: number;
  now?: () => Date;
  onError?: (e: unknown, where: string) => void;
}

/**
 * The engine's sandbox port over the runner hub, the provisioner's leases and the snapshot storage (ADR-0035). Every
 * organisation gets a view of its own: it sees a run only when the run was placed for that organisation, and reads and
 * writes that organisation's snapshot storage only.
 */
export class HubRunSandboxes implements OrgScoped<RunSandboxes> {
  constructor(private readonly o: HubRunSandboxesOptions) {}

  forOrg(orgId: OrgId): RunSandboxes {
    return new OrgRunSandboxes(this.o, orgId, this.o.blobs.forOrg(orgId));
  }
}

class OrgRunSandboxes implements RunSandboxes {
  constructor(
    private readonly o: HubRunSandboxesOptions,
    private readonly orgId: string,
    private readonly blobs: SnapshotBlobs,
  ) {}

  /** The runner the run is on, for this organisation only. */
  private async where(
    runId: string,
  ): Promise<{ runnerId: string; lease?: RunnerLease } | undefined> {
    const lease = await this.o.leases.leaseOf(runId);
    if (lease) return lease.orgId === this.orgId ? { runnerId: lease.runnerId, lease } : undefined;
    const placed = this.o.hub.placementOf(runId);
    return placed && placed.orgId === this.orgId ? { runnerId: placed.runnerId } : undefined;
  }

  private async runner(runId: string): Promise<string> {
    const at = await this.where(runId);
    if (!at) throw new SnapshotError('unavailable', `Run ${runId} has no sandbox`);
    return at.runnerId;
  }

  async of(runId: string): Promise<RunSandbox | undefined> {
    const at = await this.where(runId);
    if (!at) return undefined;
    const info = this.o.hub.runner(at.runnerId);
    const all = this.o.runtime.agentsOfRun(runId).filter((a) => a.orgId === this.orgId);
    // Placement is per agent, so a run may also have agents on another runner (a person's machine). Releasing a run
    // tells every runner of it that the run is no longer its own, which would stop those agents too; until a release
    // can name one runner, such a run keeps its sandbox.
    const elsewhere = all.some((a) => a.runnerId !== at.runnerId);
    return {
      runnerId: at.runnerId,
      provisioner: at.lease?.provisioner ?? 'inprocess',
      // Only a sandbox a provisioner made for this run frees anything when it goes.
      releasable: at.lease !== undefined && at.lease.provisioner !== 'inprocess' && !elsewhere,
      connected: info?.connected === true,
      snapshots: this.o.hub.supports(at.runnerId, RUN_SNAPSHOT_FEATURE),
      agents: all
        .filter((a) => a.runnerId === at.runnerId)
        .map((a) => ({
          id: a.id,
          definitionId: a.definitionId,
          role: a.role,
          backend: a.backend,
          restorable: this.o.restorable(a.backend),
        })),
    };
  }

  async quiesce(runId: string): Promise<string[]> {
    const at = await this.where(runId);
    if (!at) return [];
    // Only the agents in the sandbox: an agent of the run on another runner (a person's own machine) holds nothing
    // that is released, and is left running.
    const agents = this.o.runtime
      .agentsOfRun(runId)
      .filter((a) => a.orgId === this.orgId && a.runnerId === at.runnerId);
    for (const a of agents) await this.o.runtime.stop(a.id);
    return agents.map((a) => a.id);
  }

  async snapshot(runId: string, request: SnapshotRequest): Promise<StoredSnapshot> {
    const runnerId = await this.runner(runId);
    const deadlineMs = this.o.snapshotTimeoutMs ?? 15 * 60_000;
    try {
      const made = await this.o.hub.request(
        runnerId,
        'run.snapshot',
        {
          runId: runId as never,
          snapshotId: request.snapshotId,
          sessions: request.sessions as never,
          maxBytes: request.maxBytes,
        },
        { deadlineMs },
      );
      for (const part of made.parts) {
        const key = { sha256: part.sha256, bytes: part.sizeBytes };
        // A part that is already there, whole, is not read again (a repeat after a failure half way).
        if (await this.blobs.has(runId, key)) continue;
        await this.blobs.put(runId, key, this.pull(runnerId, runId, request.snapshotId, part));
      }
      return {
        id: request.snapshotId,
        takenAt: (this.o.now?.() ?? new Date()).toISOString(),
        location: this.blobs.location(runId),
        encrypted: this.blobs.encrypted,
        parts: made.parts.map((p) => ({
          id: p.id,
          kind: p.kind,
          bytes: p.sizeBytes,
          files: p.files,
          sha256: p.sha256,
        })),
      };
    } catch (e) {
      throw asSnapshotError(e, 'saving the run');
    }
  }

  /** A part, read from its runner in pieces. The storage checks the size and hash of the whole. */
  private async *pull(
    runnerId: string,
    runId: string,
    snapshotId: string,
    part: SnapshotPart,
  ): AsyncIterable<Uint8Array> {
    const maxBytes = Math.min(512 * 1024, this.o.chunkBytes ?? 256 * 1024);
    for (let offset = 0; offset < part.sizeBytes;) {
      const r = await this.o.hub.request(runnerId, 'snapshot.read', {
        runId: runId as never,
        snapshotId,
        part: part.id,
        offset,
        maxBytes,
      });
      const data = Buffer.from(r.data, 'base64');
      if (data.length === 0) throw new SnapshotError('failed', `${part.id} ended early`);
      offset += data.length;
      yield data;
      if (r.eof) break;
    }
  }

  async holds(runId: string, snapshot: StoredSnapshot): Promise<boolean> {
    for (const p of snapshot.parts)
      if (!(await this.blobs.has(runId, { sha256: p.sha256, bytes: p.bytes }))) return false;
    return true;
  }

  async release(runId: string, reason: string): Promise<void> {
    const at = await this.where(runId);
    const { hub } = this.o;
    // First the fence, which cannot fail: the runner that asks whether the run is still its own is told it is not, so a
    // sandbox that outlives this call can never act for the run again.
    hub.releaseRun(runId);
    if (at) {
      await hub
        .request(at.runnerId, 'run.release', { runId: runId as never, workspace: 'delete', reason })
        .catch(() => undefined);
    }
    this.o.runtime.releaseRun(runId);
    // A runner shared by the organisation's other runs (the dense tier) stays: only this run's place is given back.
    if (at?.lease && at.lease.tier !== 'dense') hub.forgetRunner(at.lease.runnerId);
    // Removing the sandbox is the provisioner's work; one it cannot remove now is removed by its own sweep of what
    // nothing holds. The run does not wait for that.
    await this.o.leases
      .release(runId, reason)
      .catch((e: unknown) => this.o.onError?.(e, 'sandbox-release'));
  }

  async acquire(runId: string): Promise<{ runnerId: string; provisioner: string }> {
    try {
      await this.o.leases.acquire(runId, this.orgId);
    } catch (e) {
      throw asSnapshotError(e, 'getting a sandbox', 'unavailable');
    }
    const lease = await this.o.leases.leaseOf(runId);
    if (!lease || lease.orgId !== this.orgId)
      throw new SnapshotError('unavailable', `No sandbox could be made for run ${runId}`);
    // The run is this runner's from now on: an earlier release was for the sandbox before.
    this.o.hub.place(runId, { runnerId: lease.runnerId, orgId: this.orgId });
    return { runnerId: lease.runnerId, provisioner: lease.provisioner };
  }

  async restore(runId: string, snapshot: StoredSnapshot): Promise<void> {
    const runnerId = await this.runner(runId);
    if (!this.o.hub.supports(runnerId, RUN_SNAPSHOT_FEATURE))
      throw new SnapshotError('failed', `Runner ${runnerId} cannot put a run back`);
    const parts = snapshot.parts.map((p) => ({
      id: p.id,
      kind: p.kind,
      sizeBytes: p.bytes,
      sha256: p.sha256,
      files: p.files,
    }));
    const end = this.o.hub.offerSnapshot(runnerId, {
      orgId: this.orgId,
      runId,
      snapshotId: snapshot.id,
      parts,
      read: (part, range) => this.blobs.read(runId, part.sha256, range),
    });
    try {
      await this.o.hub.request(
        runnerId,
        'run.restore',
        { runId: runId as never, snapshotId: snapshot.id, parts: parts as never },
        { deadlineMs: this.o.snapshotTimeoutMs ?? 15 * 60_000 },
      );
    } catch (e) {
      throw asSnapshotError(e, 'putting the run back');
    } finally {
      end();
    }
  }

  async discard(runId: string): Promise<void> {
    await this.blobs.remove(runId);
  }

  stored(): Promise<string[]> {
    return this.blobs.runs();
  }
}

/** A runner that is away or slow may do better later; one that refused, or bytes that do not check, will not. */
function asSnapshotError(
  e: unknown,
  doing: string,
  fallback: SnapshotError['code'] = 'failed',
): SnapshotError {
  if (e instanceof SnapshotError) return e;
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof RunnerUnavailableError)
    return new SnapshotError('unavailable', `${doing}: ${message}`);
  if (e instanceof ControlRequestError) {
    const code = e.error.code;
    return new SnapshotError(
      code === 'too_large'
        ? 'too_large'
        : code === 'timeout' || code === 'unavailable' || e.error.retryable
          ? 'unavailable'
          : 'failed',
      `${doing}: ${e.error.message}`,
    );
  }
  return new SnapshotError(fallback, `${doing}: ${message}`);
}
