import { randomUUID } from 'node:crypto';
import type { OrgId } from '@kramahq/contract';
import type { NamedLease, NamedLeaseStore } from '@kramahq/engine';
import { oneAtATime } from './documents.js';

/** Work that another server has been doing for too long to wait for. */
export class BusyError extends Error {
  constructor() {
    super('Another server is changing the same thing and has not finished. Try again in a moment.');
    this.name = 'BusyError';
  }
}

/** One at a time, for one named thing of an organisation. Not re-entrant: work must not ask for the lock it holds. */
export interface OrgLocks {
  run<T>(orgId: OrgId, name: string, work: () => Promise<T>): Promise<T>;
}

/** For the only server on its disk. */
export const localLocks: OrgLocks = {
  run: (orgId, name, work) => oneAtATime(`lock:${orgId}:${name}`, work),
};

export interface LeaseLockOptions {
  /** How long a lease lasts without a renewal: how long others wait for a server that crashed. Default 30 s. */
  ttlMs?: number;
  /** How often it is renewed. Default a third of `ttlMs`. */
  renewEveryMs?: number;
  /** How long to wait for another server before giving up. Default 2 minutes. */
  waitMs?: number;
  /** How often a lease someone else holds is asked for again. Default 200 ms. */
  pollMs?: number;
  onError?: (e: unknown) => void;
}

/**
 * Locks between servers, as leases in the database: a holder renews its lease while it works, and one that crashed loses
 * it when it lapses. A lease keeps servers out of each other's way; it is not what keeps the data right. A holder that
 * lost its lease while it hung is stopped where it writes, by the version it names (`JsonDocument.put`).
 */
export class LeaseLocks implements OrgLocks {
  // Its own for each instance: two servers in one process are two holders.
  private readonly holder = randomUUID();
  constructor(
    private readonly leases: NamedLeaseStore,
    private readonly o: LeaseLockOptions = {},
  ) {}

  run<T>(orgId: OrgId, name: string, work: () => Promise<T>): Promise<T> {
    // Those waiting on this server wait in line here, and only the first of them asks the database.
    return oneAtATime(`lease:${this.holder}:${orgId}:${name}`, async () => {
      const ttlMs = this.o.ttlMs ?? 30_000;
      const q = { orgId, name, holder: this.holder };
      const lease = await this.take(q, ttlMs);
      const timer = setInterval(
        () => {
          this.leases
            .renew({ ...q, token: lease.token, ttlMs })
            .catch((e: unknown) => this.o.onError?.(e));
        },
        this.o.renewEveryMs ?? Math.ceil(ttlMs / 3),
      );
      timer.unref();
      try {
        return await work();
      } finally {
        clearInterval(timer);
        // Not given back: it lapses by itself, and what was done stands.
        await this.leases
          .release({ ...q, token: lease.token })
          .catch((e: unknown) => this.o.onError?.(e));
      }
    });
  }

  private async take(
    q: { orgId: OrgId; name: string; holder: string },
    ttlMs: number,
  ): Promise<NamedLease> {
    const until = Date.now() + (this.o.waitMs ?? 120_000);
    for (;;) {
      const got = await this.leases.acquire({ ...q, ttlMs });
      if (got) return got;
      if (Date.now() >= until) throw new BusyError();
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 200));
    }
  }
}
