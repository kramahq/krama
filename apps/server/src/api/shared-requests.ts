import { randomUUID } from 'node:crypto';
import { ORG_LOCAL, type Operation, type OrgId } from '@kramahq/contract';
import type {
  EventLog,
  IdempotencyRecords,
  IdGenerator,
  OperationRecords,
  ReplicaBus,
} from '@kramahq/engine';
import type { Principal } from './auth.js';
import { checkKey, keyInUse, keyReused, type StoredResponse } from './idempotency.js';
import {
  operationProblem,
  publishOperation,
  queuedOperation,
  seesOperation,
  type OperationContext,
  type Operations,
  type StartOperation,
} from './operations.js';
import { ApiProblem, notFound } from './problems.js';

const DAY_MS = 24 * 60 * 60_000;
const TOPIC = 'operations';

export interface SharedRequestsOptions {
  operations: OperationRecords;
  keys: IdempotencyRecords;
  events: (orgId: OrgId) => EventLog;
  ids: IdGenerator;
  /** Tells the server that runs an operation at once that it was canceled. Without it, it learns when it next says it is alive. */
  bus?: ReplicaBus;
  /** How long a server may be silent before what it was doing counts as interrupted. Default 30 s. */
  aliveMs?: number;
  /** How often it says it is there. Default a third of `aliveMs`. 0: never by itself (tests call `beat`). */
  beatEveryMs?: number;
  /** How often what others left open is looked for, and what is old removed. Default 30 s. 0: never by itself. */
  sweepEveryMs?: number;
  /** How long an ended operation and an answered key are kept. Default a day. */
  keepMs?: number;
  onError?: (e: unknown) => void;
  now?: () => Date;
}

const interrupted = () =>
  new ApiProblem(
    'unavailable',
    'The server that was doing this stopped before it had finished. Part of it may have been done: look before you start it again.',
    { title: 'Interrupted' },
  );

/**
 * What the API has under way, where several servers share a database: any of them answers for an operation another one
 * runs, and a repeated `Idempotency-Key` is known whichever server gets it. The server that does the work says so every
 * few seconds. When it stops saying it, the operation ends as failed; a key it had taken is answered as interrupted for
 * as long as keys are kept, because the work may have been done and nobody can tell: it is never done a second time.
 */
export class SharedRequests implements Operations {
  /** What this server is doing. */
  private readonly running = new Map<
    string,
    { orgId: OrgId; op: Operation; controller: AbortController }
  >();
  private readonly claims = new Map<string, OrgId>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly offBus: () => void;
  private readonly aliveMs: number;
  private readonly keepMs: number;
  private readonly now: () => Date;
  private closed = false;

  constructor(private readonly o: SharedRequestsOptions) {
    this.aliveMs = o.aliveMs ?? 30_000;
    this.keepMs = o.keepMs ?? DAY_MS;
    this.now = o.now ?? (() => new Date());
    this.offBus =
      o.bus?.subscribe(TOPIC, (m) => {
        this.running.get((m as { canceled: string }).canceled)?.controller.abort();
      }) ?? (() => undefined);
    const every = (ms: number, work: () => Promise<void>) => {
      if (ms <= 0) return;
      const t = setInterval(() => void work().catch((e: unknown) => o.onError?.(e)), ms);
      t.unref();
      this.timers.push(t);
    };
    every(o.beatEveryMs ?? Math.ceil(this.aliveMs / 3), () => this.beat());
    every(o.sweepEveryMs ?? 30_000, () => this.sweep());
  }

  // ---- long-running operations ----------------------------------------------------------------------------------------

  async start(
    s: StartOperation,
    run: (c: OperationContext) => Promise<Record<string, unknown> | void>,
  ): Promise<Operation> {
    const op = queuedOperation(this.o.ids, s);
    const orgId = s.orgId ?? ORG_LOCAL;
    // Written before it is answered: the next request for it may reach another server.
    await this.o.operations.add(orgId, op.id, {
      owner: s.owner,
      value: op,
      aliveMs: this.aliveMs,
    });
    const answer = structuredClone(op);
    const controller = new AbortController();
    this.running.set(op.id, { orgId, op, controller });
    void this.execute(orgId, op, controller, run)
      // After `close` it has been said already that this ended.
      .catch((e: unknown) => (this.closed ? undefined : this.o.onError?.(e)))
      .finally(() => this.running.delete(op.id));
    return answer;
  }

  private async execute(
    orgId: OrgId,
    op: Operation,
    controller: AbortController,
    run: (c: OperationContext) => Promise<Record<string, unknown> | void>,
  ): Promise<void> {
    const { signal } = controller;
    // One write after the other, so an older state never lands on a newer one.
    let writes: Promise<unknown> = Promise.resolve();
    try {
      op.status = 'running';
      op.startedAt = this.now().toISOString();
      if (!(await this.o.operations.write(orgId, op.id, op))) return; // canceled already
      await this.publish('operation.progress', orgId, op);
      if (signal.aborted) return;
      const result = await run({
        signal,
        progress: (fraction, message) => {
          if (op.status !== 'running' || signal.aborted) return;
          op.progress = Math.min(Math.max(fraction, 0), 1);
          if (message !== undefined) op.message = message;
          const now = structuredClone(op);
          writes = writes
            .then(async () => {
              if (await this.o.operations.write(orgId, op.id, now))
                await this.publish('operation.progress', orgId, now);
            })
            .catch((e: unknown) => this.o.onError?.(e));
        },
      });
      op.status = 'succeeded';
      op.progress = 1;
      if (result) op.result = result;
    } catch (e) {
      op.status = 'failed';
      op.error = operationProblem(e);
    }
    op.endedAt = this.now().toISOString();
    await writes;
    await this.end(orgId, op);
  }

  /** Ends an operation, unless it has ended: canceled meanwhile, or given up on by another server. */
  private async end(orgId: OrgId, op: Operation): Promise<void> {
    for (let i = 1; ; i++)
      try {
        if (await this.o.operations.write(orgId, op.id, op, { end: true }))
          await this.publish(
            op.status === 'succeeded' ? 'operation.succeeded' : 'operation.failed',
            orgId,
            op,
          );
        return;
      } catch (e) {
        // A database that is away for a moment does not lose the result. After that, it ends as interrupted.
        if (i >= 5 || this.closed) throw e;
        await new Promise((r) => setTimeout(r, 200 * 2 ** i));
      }
  }

  async get(id: string, principal: Principal, orgId: OrgId = ORG_LOCAL): Promise<Operation> {
    const rec = await this.seen(id, principal, orgId);
    if (!rec.lapsed) return rec.op;
    await this.giveUp(orgId, id);
    return (await this.seen(id, principal, orgId)).op;
  }

  async cancel(id: string, principal: Principal, orgId: OrgId = ORG_LOCAL): Promise<Operation> {
    for (;;) {
      const { op, open, lapsed } = await this.seen(id, principal, orgId);
      if (op.status === 'canceled') return op;
      if (!open) throw new ApiProblem('conflict', `The operation already ${op.status}`);
      if (lapsed) {
        await this.giveUp(orgId, id);
        continue;
      }
      op.status = 'canceled';
      op.endedAt = this.now().toISOString();
      if (!(await this.o.operations.write(orgId, id, op, { end: true }))) continue;
      this.running.get(id)?.controller.abort();
      await this.o.bus?.publish(TOPIC, { canceled: id }).catch((e: unknown) => this.o.onError?.(e));
      // The contract has no `operation.canceled` event: a cancel is a failure with a `canceled` status in its data.
      await this.publish('operation.failed', orgId, op);
      return op;
    }
  }

  private async seen(id: string, principal: Principal, orgId: OrgId) {
    const rec = await this.o.operations.get(orgId, id);
    if (!rec || !seesOperation({ owner: rec.owner, orgId }, principal, orgId))
      throw notFound('Operation', id);
    return { op: rec.value as Operation, open: rec.open, lapsed: rec.lapsed };
  }

  /** Ends as failed what a server that is gone was doing. One that is only slow finds it ended, and its result is not taken. */
  private async giveUp(orgId: OrgId, id: string): Promise<void> {
    const rec = await this.o.operations.get(orgId, id);
    if (!rec?.lapsed) return;
    const op = rec.value as Operation;
    op.status = 'failed';
    op.endedAt = this.now().toISOString();
    op.error = interrupted().problem;
    if (await this.o.operations.write(orgId, id, op, { end: true, lapsed: true }))
      await this.publish('operation.failed', orgId, op);
  }

  private publish(type: string, orgId: OrgId, op: Operation): Promise<void> {
    return publishOperation(this.o.events(orgId), type, op);
  }

  // ---- Idempotency-Key --------------------------------------------------------------------------------------------------

  /** Takes the key before the work starts. Answers how to give the response, or the one that was given. */
  async take(
    orgId: OrgId,
    caller: string,
    key: string,
    fingerprint: string,
  ): Promise<{ replay: StoredResponse } | { claim: string }> {
    checkKey(key);
    const claim = randomUUID();
    const used = await this.o.keys.claim(orgId, {
      caller,
      key,
      claim,
      fingerprint,
      aliveMs: this.aliveMs,
      keepMs: this.keepMs,
    });
    if (!used) {
      this.claims.set(claim, orgId);
      return { claim };
    }
    if (used.fingerprint !== fingerprint) throw keyReused();
    if (used.response) return { replay: used.response as StoredResponse };
    if (!used.lapsed) throw keyInUse();
    throw new ApiProblem(
      'conflict',
      'The server that was handling the request with this Idempotency-Key stopped before it answered. The request may have been carried out, so it is not made again: look, and use a new key if it was not',
    );
  }

  /** Keeps the answer. It never throws: the work is done, whatever becomes of this. */
  async complete(claim: string, response: StoredResponse): Promise<void> {
    await this.settle(claim, (orgId) =>
      response.status >= 500
        ? this.o.keys.abandon(orgId, claim)
        : this.o.keys.answer(orgId, claim, response),
    );
  }

  async abandon(claim: string): Promise<void> {
    await this.settle(claim, (orgId) => this.o.keys.abandon(orgId, claim));
  }

  private async settle(claim: string, work: (orgId: OrgId) => Promise<void>): Promise<void> {
    const orgId = this.claims.get(claim);
    if (!orgId) return;
    try {
      for (let i = 1; ; i++)
        try {
          return await work(orgId);
        } catch (e) {
          if (i >= 3) throw e;
          await new Promise((r) => setTimeout(r, 100 * i));
        }
    } catch (e) {
      // The key then lapses, and is answered as interrupted.
      this.o.onError?.(e);
    } finally {
      this.claims.delete(claim);
    }
  }

  // ---- being there, and who is not --------------------------------------------------------------------------------------

  /** Says what this server is still doing, and stops what someone ended. */
  async beat(): Promise<void> {
    const byOrg = new Map<OrgId, { ops: string[]; claims: string[] }>();
    const of = (orgId: OrgId) => {
      let has = byOrg.get(orgId);
      if (!has) byOrg.set(orgId, (has = { ops: [], claims: [] }));
      return has;
    };
    for (const [id, r] of this.running) of(r.orgId).ops.push(id);
    for (const [claim, orgId] of this.claims) of(orgId).claims.push(claim);
    for (const [orgId, { ops, claims }] of byOrg) {
      const open = new Set(await this.o.operations.keepAlive(orgId, ops, this.aliveMs));
      for (const id of ops) if (!open.has(id)) this.running.get(id)?.controller.abort();
      await this.o.keys.keepAlive(orgId, claims, this.aliveMs);
    }
  }

  /** Ends what servers that are gone were doing, so that whoever waits for it hears of it, and removes what is old. */
  async sweep(): Promise<void> {
    for (const { orgId, id } of await this.o.operations.lapsed(100)) await this.giveUp(orgId, id);
    await this.o.operations.expire(this.keepMs);
    await this.o.keys.expire();
  }

  /** Stops, and says at once of what was not finished that it is not going to be. */
  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.offBus();
    for (const { orgId, op, controller } of this.running.values()) {
      controller.abort();
      const last: Operation = {
        ...structuredClone(op),
        status: 'failed',
        endedAt: this.now().toISOString(),
        error: interrupted().problem,
      };
      delete last.result;
      await this.end(orgId, last).catch((e: unknown) => this.o.onError?.(e));
    }
  }
}
