/** Operations and `Idempotency-Key`s of servers that share a database: `a` and `b` are two servers on one. */
import { ORG_LOCAL, ROUTES, operation, type Operation, type OrgId } from '@kramahq/contract';
import { MemoryReplicaNetwork } from '@kramahq/engine';
import { InMemoryEventLog, SequentialIds } from '@kramahq/engine/testing';
import { openPglite, type OpenedStore } from '@kramahq/store';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SharedRequests, type SharedRequestsOptions } from '../src/index.js';

const OTHER = 'org_reqOther' as OrgId;
const person = (id: string, orgId: OrgId, role: string) => ({
  id,
  name: id,
  memberships: [{ orgId, roles: [role as 'admin'] }],
  permissions: [],
});
const ann = person('u_ann', ORG_LOCAL, 'operator');
const bob = person('u_bob', ORG_LOCAL, 'operator');
const boss = person('u_boss', ORG_LOCAL, 'admin');
const stranger = person('u_ann', OTHER, 'admin');
const problem = (status: number, detail: RegExp) =>
  expect.objectContaining({
    problem: expect.objectContaining({ status, detail: expect.stringMatching(detail) }),
  });

let store: OpenedStore;
const made: SharedRequests[] = [];
const errors: unknown[] = [];
beforeAll(async () => {
  store = await openPglite();
}, 120_000);
afterAll(() => store.close());
afterEach(async () => {
  for (const s of made.splice(0)) await s.close();
  expect(errors.splice(0)).toEqual([]);
});

const events = new InMemoryEventLog();
const ids = new SequentialIds();
const server = (o: Partial<SharedRequestsOptions> = {}) => {
  const s = new SharedRequests({
    operations: store.operations,
    keys: store.idempotency,
    events: () => events,
    ids,
    aliveMs: 60_000,
    beatEveryMs: 0,
    sweepEveryMs: 0,
    onError: (e) => errors.push(e),
    ...o,
  });
  made.push(s);
  return s;
};
const forever = (signal: AbortSignal) =>
  new Promise<never>((_, no) =>
    signal.addEventListener('abort', () => no(new Error('stopped')), { once: true }),
  );
const until = async <T>(get: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = await get();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out');
};
const eventsOf = async (id: string) =>
  (await events.read({ topics: [`operations:${id}`] })).map((e) => e.type);

describe('operations of servers that share a database', () => {
  it('are answered for by any of them, to the caller and an administrator of the organisation', async () => {
    const [a, b] = [server(), server()];
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const op = await a.start({ type: 'test', owner: ann.id }, async (c) => {
      c.progress(0.5, 'half');
      await gate;
      return { done: true };
    });
    // There from the first moment, whichever server is asked next.
    expect((await b.get(op.id, ann)).id).toBe(op.id);
    const half = await until(
      () => b.get(op.id, boss) as Promise<Operation>,
      (o) => o.progress === 0.5,
    );
    expect(half).toMatchObject({ status: 'running', message: 'half' });
    await expect(b.get(op.id, bob)).rejects.toEqual(problem(404, /./));
    await expect(b.get(op.id, stranger, OTHER)).rejects.toEqual(problem(404, /./));
    await expect(b.cancel(op.id, bob)).rejects.toEqual(problem(404, /./));
    go();
    const end = await until(
      () => b.get(op.id, ann) as Promise<Operation>,
      (o) => o.status !== 'running',
    );
    expect(operation.parse(end)).toMatchObject({ status: 'succeeded', result: { done: true } });
    await until(
      () => eventsOf(op.id),
      (t) => t.at(-1) === 'operation.succeeded',
    );
    await expect(b.cancel(op.id, ann)).rejects.toEqual(problem(409, /already succeeded/));
  });

  it('are stopped by a cancel through another server, told at once or when next it says it is there', async () => {
    const hub = new MemoryReplicaNetwork();
    for (const told of [true, false]) {
      const [a, b] = [
        server(told ? { bus: hub.join('rep_a') } : {}),
        server(told ? { bus: hub.join('rep_b') } : {}),
      ];
      let stopped = false;
      const op = await a.start({ type: 'test', owner: ann.id }, async ({ signal }) => {
        await forever(signal).finally(() => (stopped = true));
      });
      expect((await b.cancel(op.id, ann)).status).toBe('canceled');
      if (!told) await a.beat();
      await until(
        async () => stopped,
        (x) => x,
      );
      expect((await a.get(op.id, ann)).status).toBe('canceled');
      expect((await b.cancel(op.id, ann)).status).toBe('canceled');
    }
  });

  it('end as interrupted when the server that ran them is gone, and what it says later does not count', async () => {
    const dead = server({ aliveMs: -1 });
    const b = server();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const run = () =>
      dead.start({ type: 'test', owner: ann.id }, async () => {
        await gate;
        return { late: true };
      });
    const interrupted = {
      status: 'failed',
      error: { title: 'Interrupted', detail: expect.stringMatching(/stopped before it had/) },
    };
    // Someone asks, or nobody does and the sweep finds it.
    const [asked, swept] = [await run(), await run()];
    await until(
      async () => (await store.operations.get(ORG_LOCAL, swept.id))!.value as Operation,
      (o) => o.status === 'running',
    );
    expect(operation.parse(await b.get(asked.id, ann))).toMatchObject(interrupted);
    await b.sweep();
    expect((await store.operations.get(ORG_LOCAL, swept.id))!.value).toMatchObject(interrupted);
    expect((await eventsOf(swept.id)).at(-1)).toBe('operation.failed');
    go();
    await new Promise((r) => setTimeout(r, 50));
    for (const op of [asked, swept]) {
      expect(await b.get(op.id, ann)).toMatchObject(interrupted);
      expect(await eventsOf(op.id)).not.toContain('operation.succeeded');
    }
  });

  it('are kept alive while they run, and end as interrupted when their server is stopped', async () => {
    const a = server({ aliveMs: 400, beatEveryMs: 50 });
    const b = server();
    const op = await a.start({ type: 'test', owner: ann.id }, ({ signal }) => forever(signal));
    await new Promise((r) => setTimeout(r, 900));
    expect((await b.get(op.id, ann)).status).toBe('running');
    await a.close();
    expect(await b.get(op.id, ann)).toMatchObject({
      status: 'failed',
      error: { title: 'Interrupted' },
    });
  });
});

describe('an Idempotency-Key used with servers that share a database', () => {
  const answer = { status: 201, body: { id: 1 }, headers: { etag: '"v1"' } };

  it('lets one request through, and answers the others as it was answered', async () => {
    const [a, b] = [server(), server()];
    const asked = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).take(ORG_LOCAL, 'u', 'once', 'f')),
    );
    const got = asked.findIndex((x) => x.status === 'fulfilled');
    expect(asked.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(asked.find((x) => x.status === 'rejected')).toMatchObject({
      reason: { problem: { status: 409 }, headers: { 'retry-after': '1' } },
    });
    const { claim } = (asked[got] as PromiseFulfilledResult<{ claim: string }>).value;
    await (got % 2 ? a : b).complete(claim, answer);
    for (const s of [a, b])
      expect(await s.take(ORG_LOCAL, 'u', 'once', 'f')).toEqual({ replay: answer });
    await expect(b.take(ORG_LOCAL, 'u', 'once', 'g')).rejects.toEqual(problem(409, /different/));
    // Another caller, and the same one in another organisation, has keys of their own.
    expect(await b.take(ORG_LOCAL, 'v', 'once', 'f')).toHaveProperty('claim');
    expect(await b.take(OTHER, 'u', 'once', 'f')).toHaveProperty('claim');
    await expect(b.take(ORG_LOCAL, 'u', 'x'.repeat(256), 'f')).rejects.toEqual(problem(422, /./));
  });

  it('may be used again after a failure of the server, and not after its server was gone', async () => {
    const [a, b] = [server(), server()];
    const failed = (await a.take(ORG_LOCAL, 'u', 'failed', 'f')) as { claim: string };
    await a.complete(failed.claim, { ...answer, status: 503 });
    expect(await b.take(ORG_LOCAL, 'u', 'failed', 'f')).toHaveProperty('claim');

    const dead = server({ aliveMs: -1 });
    const held = (await dead.take(ORG_LOCAL, 'u', 'held', 'f')) as { claim: string };
    await b.sweep();
    for (let i = 0; i < 2; i++)
      await expect(b.take(ORG_LOCAL, 'u', 'held', 'f')).rejects.toEqual(
        problem(409, /may have been carried out/),
      );
    // It was only slow: then the true answer is given.
    await dead.complete(held.claim, answer);
    expect(await b.take(ORG_LOCAL, 'u', 'held', 'f')).toEqual({ replay: answer });
  });

  it('does not fail a request whose answer cannot be kept', async () => {
    const s = server({
      keys: Object.assign(Object.create(store.idempotency) as typeof store.idempotency, {
        answer: async () => {
          throw new Error('The database is away');
        },
      }),
    });
    const { claim } = (await s.take(ORG_LOCAL, 'u', 'away', 'f')) as { claim: string };
    await s.complete(claim, answer);
    expect(errors.splice(0)).toHaveLength(1);
  });

  // What these answer is written to the database for a day. None of them answers with a token, a password or the value of
  // a secret: a webhook schedule names its secret, and a run holds nothing its own row does not. Look before adding one.
  it('is taken only by routes whose answer holds no secret', () => {
    expect(
      ROUTES.filter((r) => r.idempotent)
        .map((r) => r.operationId)
        .sort(),
    ).toEqual([
      'createProject',
      'createRun',
      'createSchedule',
      'installAgentDefinition',
      'installPack',
    ]);
  });
});
