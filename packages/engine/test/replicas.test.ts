import { describe, expect, it } from 'vitest';
import {
  MemoryReplicaNetwork,
  Membership,
  Relay,
  RelayError,
  RelayFailure,
  RunOwnership,
  type ReplicaBus,
} from '../src/index.js';
import {
  MemoryReplicaDirectory,
  MemoryRunLeaseStore,
  replicaBusContract,
  replicaDirectoryContract,
  runLeaseStoreContract,
} from '../src/testing/index.js';

const h = { describe, it, expect } as never;

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

replicaBusContract(h, (ids) => {
  const net = new MemoryReplicaNetwork();
  return ids.map((id) => net.join(id));
});
runLeaseStoreContract(h, () => new MemoryRunLeaseStore());
replicaDirectoryContract(h, () => new MemoryReplicaDirectory());

const pair = (): [ReplicaBus, ReplicaBus, MemoryReplicaNetwork] => {
  const net = new MemoryReplicaNetwork();
  return [net.join('a'), net.join('b'), net];
};

describe('Relay', () => {
  it('answers a call, and carries a failure with its code and data', async () => {
    const [a, b] = pair();
    const ra = new Relay(a);
    const rb = new Relay(b);
    rb.handle('add', (p) => (p as { x: number }).x + 1);
    rb.handle('nope', () => {
      throw new RelayFailure('control_error', 'refused', { why: 'because' });
    });
    expect(await ra.call('b', 'add', { x: 41 })).toBe(42);
    const e = await ra.call('b', 'nope', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayError);
    expect(e).toMatchObject({ code: 'control_error', data: { why: 'because' } });
    await expect(ra.call('b', 'missing', {})).rejects.toMatchObject({ code: 'no_handler' });
  });

  it('fails a call at its deadline, and at once when the replica is gone', async () => {
    const [a, , net] = pair();
    const ra = new Relay(a, { deadlineMs: 20 });
    net.cut('b');
    await expect(ra.call('b', 'x', {})).rejects.toMatchObject({ code: 'timeout' });
    const waiting = ra.call('b', 'x', {}, { deadlineMs: 5000 });
    ra.peerGone('b');
    await expect(waiting).rejects.toMatchObject({ code: 'gone' });
  });

  it('streams a body both ways with a head each way, in order, past the flow-control window', async () => {
    const [a, b] = pair();
    const ra = new Relay(a);
    const rb = new Relay(b);
    rb.handlePipe('echo', (params, pipe) => {
      void (async () => {
        const chunks: Uint8Array[] = [];
        for await (const c of pipe.incoming) chunks.push(c);
        await pipe.sendHead({ status: 200, saw: params });
        // Answer with the body reversed in two writes.
        const all = Buffer.concat(chunks);
        await pipe.write(all.subarray(0, 100_000));
        await pipe.write(all.subarray(100_000));
        await pipe.end();
      })();
    });
    const pipe = ra.openPipe('b', 'echo', { path: '/x' });
    const body = Buffer.alloc(300_000);
    for (let i = 0; i < body.length; i++) body[i] = i % 251;
    await pipe.write(body);
    await pipe.end();
    expect(await pipe.head).toEqual({ status: 200, saw: { path: '/x' } });
    const parts: Uint8Array[] = [];
    for await (const c of pipe.incoming) parts.push(c);
    expect(Buffer.concat(parts).equals(body)).toBe(true);
    await pipe.done;
  });

  it('aborts both ends of a stream, and when the peer leaves', async () => {
    const [a, b] = pair();
    const ra = new Relay(a);
    const rb = new Relay(b);
    const serverSide: { pipe?: ReturnType<Relay['openPipe']> } = {};
    rb.handlePipe('hold', (_p, pipe) => void (serverSide.pipe = pipe));
    const pipe = ra.openPipe('b', 'hold', {});
    await tick();
    serverSide.pipe!.abort('stopped', 'no more');
    await expect(pipe.head).rejects.toMatchObject({ code: 'stopped' });
    await expect(pipe.done).rejects.toMatchObject({ code: 'stopped' });
    const second = ra.openPipe('b', 'hold', {});
    await tick();
    ra.peerGone('b');
    await expect(second.done).rejects.toMatchObject({ code: 'gone' });
  });
});

describe('Membership', () => {
  it('sees replicas join, and leave at once when one says goodbye or at the ttl when it falls silent', async () => {
    const net = new MemoryReplicaNetwork();
    const dir = new MemoryReplicaDirectory();
    let now = new Date('2026-12-16T10:00:00.000Z');
    const make = (id: string) =>
      new Membership({
        bus: net.join(id),
        directory: dir,
        clock: () => now,
        heartbeatMs: 0,
        ttlMs: 10_000,
      });
    const a = make('a');
    const b = make('b');
    const changes: string[] = [];
    a.onChange((c) => changes.push(`${c.type}:${c.replicaId}`));
    await a.start();
    await b.start();
    await a.tick();
    expect(a.liveIds().sort()).toEqual(['a', 'b']);
    // A stops talking without saying goodbye: gone at the ttl.
    now = new Date(now.getTime() + 15_000);
    await a.tick();
    expect(a.isLive('b')).toBe(false);
    await b.tick();
    await a.tick();
    expect(a.isLive('b')).toBe(true);
    // A goodbye is heard at once.
    await b.stop();
    await tick();
    expect(a.isLive('b')).toBe(false);
    expect(changes).toEqual(['join:b', 'leave:b', 'join:b', 'leave:b']);
  });
});

describe('RunOwnership', () => {
  it('holds a run for one replica at a time and renews its leases together', async () => {
    const store = new MemoryRunLeaseStore();
    let now = new Date('2026-12-16T10:00:00.000Z');
    const lost: string[] = [];
    const a = new RunOwnership({
      store,
      replicaId: 'a',
      clock: () => now,
      ttlMs: 1000,
      renewEveryMs: 0,
      onLost: (r) => lost.push(r),
    });
    const b = new RunOwnership({
      store,
      replicaId: 'b',
      clock: () => now,
      ttlMs: 1000,
      renewEveryMs: 0,
    });
    expect(await a.acquire('org_local', 'run_1')).toEqual({ mine: true, token: 1 });
    expect(await b.acquire('org_local', 'run_1')).toEqual({ mine: false, holder: 'a' });
    now = new Date(now.getTime() + 600);
    expect(await a.renewNow()).toEqual([]);
    now = new Date(now.getTime() + 600);
    expect(await b.acquire('org_local', 'run_1')).toMatchObject({ mine: false });
  });

  it('loses a run it was too slow to renew, tells its owner, and the new holder has a larger token', async () => {
    const store = new MemoryRunLeaseStore();
    let now = new Date('2026-12-16T10:00:00.000Z');
    const lost: string[] = [];
    const a = new RunOwnership({
      store,
      replicaId: 'a',
      clock: () => now,
      ttlMs: 1000,
      renewEveryMs: 0,
      onLost: (r) => lost.push(r),
    });
    const b = new RunOwnership({
      store,
      replicaId: 'b',
      clock: () => now,
      ttlMs: 1000,
      renewEveryMs: 0,
    });
    await a.acquire('org_local', 'run_1');
    now = new Date(now.getTime() + 2000); // a was paused past its lease
    expect((await b.lapsed()).map((l) => l.runId)).toEqual(['run_1']);
    expect(await b.acquire('org_local', 'run_1')).toEqual({ mine: true, token: 2 });
    expect(await a.renewNow()).toEqual(['run_1']);
    expect(lost).toEqual(['run_1']);
    expect(a.holds('run_1')).toBe(false);
    expect(b.holds('run_1')).toBe(true);
  });

  it('abandons its leases on a graceful stop, so another replica takes the runs at once', async () => {
    const store = new MemoryRunLeaseStore();
    const now = new Date('2026-12-16T10:00:00.000Z');
    const a = new RunOwnership({ store, replicaId: 'a', clock: () => now, renewEveryMs: 0 });
    const b = new RunOwnership({ store, replicaId: 'b', clock: () => now, renewEveryMs: 0 });
    await a.acquire('org_local', 'run_1');
    await a.stop();
    expect((await b.lapsed()).map((l) => l.runId)).toEqual(['run_1']);
    expect(await b.acquire('org_local', 'run_1')).toMatchObject({ mine: true, token: 2 });
  });
});
