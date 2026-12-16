import { randomUUID } from 'node:crypto';
import type { OrgId } from '@kramahq/contract';
import {
  DomainError,
  LocalHibernationQueue,
  Membership,
  Relay,
  RelayError,
  RelayFailure,
  RunDrivenElsewhereError,
  RunOwnership,
  type DomainErrorCode,
  type HibernationQueue,
  type ReplicaBus,
} from '@kramahq/engine';
import type { OrchestratorRunner, RunCommand, RunOwnershipGate } from '@kramahq/orchestrator-mcp';
import type { HubReplicas } from '@kramahq/runner-hub';
import { PgReplicaBus, type OpenedStore } from '@kramahq/store';

/** How this server takes part when several share one database (M13.6b). Absent: it is the only one, and none of this runs. */
export interface ReplicaOptions {
  /** This replica's id, unique among the live ones. Default: a random one (a pod restart is a new replica). */
  id?: string;
  /** How replicas reach each other. Default: `LISTEN/NOTIFY` on the database. */
  bus?: ReplicaBus;
  /** How long a run's lease lasts without a renewal (ms). Default 30 000. */
  leaseMs?: number;
  /** How often held leases are renewed. Default a third of the lease; 0 turns the timer off (tests call `ownership.renewNow`). */
  renewEveryMs?: number;
  /** How often this replica writes its heartbeat. Default 5 000; 0 turns the timer off. */
  heartbeatMs?: number;
  /** A replica silent for this long is gone (ms). Default 20 000. */
  livenessMs?: number;
  /** How often lapsed leases are looked for. Default 10 000; 0 turns the timer off (tests call `takeover.scan`). */
  takeoverEveryMs?: number;
  /** How often the runners this replica holds are announced again, to heal missed messages. Default 15 000; 0 turns it off. */
  announceEveryMs?: number;
  /** How long a call to another replica waits (ms). Default 30 000. */
  callDeadlineMs?: number;
  /** The clock of leases and heartbeats. Default the wall clock. */
  clock?: () => Date;
}

/** Which replica this server is, and how it reaches the others. */
export interface Replicas {
  id: string;
  bus: ReplicaBus;
  relay: Relay;
  membership: Membership;
  ownership: RunOwnership;
  /** Looks for lapsed leases: runs whose server is gone. */
  takeover: { scan(): Promise<string[]> };
  /** What the hub needs to see the other replicas' runners. */
  hub: HubReplicas;
  /** The runner's way to drive a run on one server at a time. */
  gate: RunOwnershipGate;
  /**
   * Who works on a run's hibernation (saving it, putting it back, throwing its snapshot away): the replica that holds the
   * run's lease, or one that takes it for the length of the work. A run another live replica holds is refused with
   * `RunDrivenElsewhereError`, for that replica does the work (it sees the same events and jobs).
   */
  hibernationQueue(orgId: OrgId): HibernationQueue;
  /**
   * Stops taking runs over and waits for a take-over in progress to finish. Called first when the server shuts down: nothing
   * may start driving a run, or touch the database, once the rest of the shutdown has begun.
   */
  quiesce(): Promise<void>;
  /** Tells the others what this replica does for them, once the pieces it serves exist. */
  attach(o: {
    runner: OrchestratorRunner;
    /** Recovers one run this replica just took over (as after a crash). */
    recover(orgId: OrgId, runId: string): Promise<void>;
    knows(orgId: OrgId): boolean;
  }): void;
  close(): Promise<void>;
}

/** Joins the replicas of this deployment. */
export async function createReplicas(
  db: OpenedStore,
  o: ReplicaOptions & { onError?: (e: unknown, where: string) => void },
): Promise<Replicas> {
  const id = o.id ?? `rep_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const onError = o.onError ?? (() => undefined);
  const bus = o.bus ?? (await PgReplicaBus.open(db.notifier(), { replicaId: id, onError }));
  const membership = new Membership({
    bus,
    directory: db.replicas,
    ...(o.clock ? { clock: o.clock } : {}),
    ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
    ...(o.livenessMs ? { ttlMs: o.livenessMs } : {}),
    onError,
  });
  const relay = new Relay(bus, {
    ...(o.callDeadlineMs ? { deadlineMs: o.callDeadlineMs } : {}),
    onError,
  });
  const live = (replicaId: string) => membership.isLive(replicaId);
  let served:
    | {
        runner: OrchestratorRunner;
        recover: (orgId: OrgId, runId: string) => Promise<void>;
        knows: (o: OrgId) => boolean;
      }
    | undefined;
  const ownership = new RunOwnership({
    store: db.leases,
    replicaId: bus.replicaId,
    ...(o.clock ? { clock: o.clock } : {}),
    ...(o.leaseMs ? { ttlMs: o.leaseMs } : {}),
    ...(o.renewEveryMs !== undefined ? { renewEveryMs: o.renewEveryMs } : {}),
    // A run whose lease was not renewed is the new holder's: stop driving it, write nothing more.
    onLost: (runId) => served?.runner.lose(runId),
    onError,
  });

  const gate: RunOwnershipGate = {
    acquire: async (orgId, runId) =>
      (await ownership.acquire(orgId, runId)).mine ? 'mine' : 'other',
    release: (runId) => ownership.release(runId),
    forward: async (orgId, runId, command) => {
      const holder = await ownership.holderOf(orgId, runId, live);
      if (!holder) return false;
      try {
        await relay.call(
          holder,
          'run.command',
          { orgId, runId, command },
          { deadlineMs: o.callDeadlineMs ?? 120_000 },
        );
        return true;
      } catch (e) {
        // What the other server refused is this caller's refusal too (the run is not in a state for it, say).
        if (e instanceof RelayError && e.code === 'domain')
          throw new DomainError((e.data as { code: DomainErrorCode }).code, e.message);
        if (e instanceof RelayError) return false; // it did not answer, or left
        throw e;
      }
    },
  };
  relay.handle('run.command', async (p) => {
    const q = p as { orgId: OrgId; runId: string; command: RunCommand };
    if (!served) throw new RelayFailure('unavailable', 'This server is starting');
    try {
      await served.runner.carryOut(q.orgId, q.runId, q.command);
    } catch (e) {
      if (e instanceof DomainError) throw new RelayFailure('domain', e.message, { code: e.code });
      throw e;
    }
    return null;
  });

  // ---- taking over what a replica that is gone was driving ---------------------------------------
  let scanning: Promise<string[]> | undefined;
  let quiet = false;
  const scanOnce = async (): Promise<string[]> => {
    const taken: string[] = [];
    if (!served || quiet) return taken;
    for (const lapsed of await ownership.lapsed(50)) {
      if (quiet) break;
      if (!served.knows(lapsed.orgId)) continue;
      const got = await ownership.acquire(lapsed.orgId, lapsed.runId);
      if (!got.mine) continue;
      taken.push(lapsed.runId);
      try {
        await served.recover(lapsed.orgId, lapsed.runId);
      } catch (e) {
        onError(e, 'takeover');
      }
      // A run with no orchestrator to drive (finished, or waiting on a person) has nothing to hold it.
      if (!served.runner.isDriving(lapsed.runId)) await ownership.release(lapsed.runId);
    }
    return taken;
  };
  const takeover = {
    scan: () => (scanning ??= scanOnce().finally(() => (scanning = undefined))),
  };
  let offLeave = (): void => undefined;
  let timer: NodeJS.Timeout | undefined;
  const every = o.takeoverEveryMs ?? 10_000;
  if (every > 0) {
    timer = setInterval(() => void takeover.scan().catch((e) => onError(e, 'takeover')), every);
    timer.unref();
  }
  // A replica leaving is the usual reason a lease lapses: look at once instead of at the next round.
  offLeave = membership.onChange((c) => {
    if (c.type === 'leave') void takeover.scan().catch((e) => onError(e, 'takeover'));
  });

  await membership.start();
  ownership.start();

  return {
    id: bus.replicaId,
    bus,
    relay,
    membership,
    ownership,
    takeover,
    gate,
    hub: {
      bus,
      relay,
      membership,
      ...(o.announceEveryMs !== undefined ? { announceEveryMs: o.announceEveryMs } : {}),
      ownerOf: (orgId, runId) => ownership.holderOf(orgId as OrgId, runId, live),
    },
    attach: (a) => {
      served = a;
    },
    hibernationQueue(orgId) {
      const local = new LocalHibernationQueue();
      return {
        idle: () => local.idle(),
        run: (runId, work) =>
          local.run(runId, async () => {
            if (ownership.holds(runId)) return work();
            const got = await ownership.acquire(orgId, runId);
            if (!got.mine) throw new RunDrivenElsewhereError(runId);
            try {
              return await work();
            } finally {
              // Taken for this work alone: given back unless an orchestrator started driving the run meanwhile.
              if (!served?.runner.isDriving(runId))
                await ownership.release(runId).catch((e: unknown) => onError(e, 'lease-release'));
            }
          }),
      };
    },
    async quiesce() {
      quiet = true;
      clearInterval(timer);
      offLeave();
      await scanning?.catch(() => undefined);
    },
    async close() {
      quiet = true;
      clearInterval(timer);
      offLeave();
      await scanning?.catch(() => undefined);
      // Leases of runs still unfinished are abandoned so another replica takes them now, not at their expiry.
      await ownership.stop();
      await membership.stop();
      relay.close();
      await bus.close();
    },
  };
}
