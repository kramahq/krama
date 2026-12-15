import { ORG_LOCAL, type Run } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { DomainError, createEngine, type Engine } from '../../src/index.js';
import {
  FakeClock,
  FakePackRepository,
  authorReviewerPack,
  createFakeTenantPorts,
  fakePortsForOrg,
  type FakeTenantPorts,
} from '../../src/testing/index.js';
import { arjun, priya, setup, types } from './helpers.js';

const input = { text: 'notes' };
const create = (e: Engine) => e.runs.create({ packId: 'pack_demo', input }, priya);

/** The tenant ports of a deployment where the demo pack is installed for the organisations a test names. */
function deployment(...orgs: string[]): FakeTenantPorts {
  const tenant = createFakeTenantPorts([authorReviewerPack()]);
  for (const o of orgs)
    (tenant.packs.forOrg(o as never) as FakePackRepository).add(authorReviewerPack());
  return tenant;
}

/** An engine for a hosted organisation, with the deployment defaults and a list of the runs it was asked to start. */
function hosted(defaults: Record<string, number | null>, orgId = 'org_acme') {
  const tenant = deployment(orgId);
  const p = fakePortsForOrg(tenant, orgId as never);
  const started: Run[] = [];
  const engine = createEngine(
    p,
    { quotas: { defaults } },
    {
      delivery: { sleep: async () => undefined },
      startRun: async (r) => void started.push(r),
    },
  );
  return { p, engine, started, tenant };
}

describe('quotas: concurrent runs', () => {
  it('queue a run over the limit instead of failing, keep it visible, and start it when a run ends', async () => {
    const { engine, p, started } = hosted({ concurrentRuns: 2 });
    const a = await create(engine);
    const b = await create(engine);
    const c = await create(engine);
    expect([a.status, b.status, c.status]).toEqual(['planning', 'planning', 'queued']);
    expect(c.statusReason).toBe(
      'Your organisation is at its limit of 2 active runs; this one starts when one finishes.',
    );
    expect((await types(p, c.id)).includes('run.created')).toBe(true);
    expect((await engine.quotas.usage(0)).queuedRuns).toBe(1);

    await engine.runs.stop(a.id, arjun);
    await engine.runs.settled();
    const after = (await p.store.runs.get(c.id))!.value.run;
    expect(after.status).toBe('planning');
    expect(after.statusReason).toBeUndefined();
    expect(started.map((r) => r.id)).toEqual([c.id]);
    expect((await types(p, c.id)).filter((t) => t === 'run.updated')).toHaveLength(1);
  });

  it('start waiting runs oldest first, only as many as there are free slots', async () => {
    const { engine, p, started } = hosted({ concurrentRuns: 1 });
    const first = await create(engine);
    const q1 = await create(engine);
    const q2 = await create(engine);
    const q3 = await create(engine);
    await engine.runs.stop(first.id, arjun);
    await engine.runs.settled();
    expect(started.map((r) => r.id)).toEqual([q1.id]);
    expect((await p.store.runs.get(q2.id))!.value.run.status).toBe('queued');
    await engine.runs.stop(q1.id, arjun);
    await engine.runs.settled();
    expect(started.map((r) => r.id)).toEqual([q1.id, q2.id]);
    expect((await p.store.runs.get(q3.id))!.value.run.status).toBe('queued');
  });

  it('count a paused or waiting run as open, so pausing does not make room', async () => {
    const { engine } = hosted({ concurrentRuns: 1 });
    const a = await create(engine);
    await engine.runs.pause(a.id, priya);
    expect((await create(engine)).status).toBe('queued');
  });

  it('let a queued run be stopped while it waits, and never start it afterwards', async () => {
    const { engine, p, started } = hosted({ concurrentRuns: 1 });
    const a = await create(engine);
    const q = await create(engine);
    await engine.runs.stop(q.id, priya);
    expect((await p.store.runs.get(q.id))!.value.run.status).toBe('stopped');
    await engine.runs.stop(a.id, priya);
    await engine.runs.settled();
    expect(started).toEqual([]);
  });

  it('start the queue when an administrator raises the limit', async () => {
    const { engine, p, started } = hosted({ concurrentRuns: 1 });
    await create(engine);
    const q = await create(engine);
    await engine.quotas.set({ concurrentRuns: 3 }, arjun);
    expect((await p.store.runs.get(q.id))!.value.run.status).toBe('planning');
    expect(started.map((r) => r.id)).toEqual([q.id]);
    const audit = (await p.store.audit.list()).items.map((x) => x.action);
    expect(audit).toContain('org.quotas.updated');
    expect(audit).toContain('run.dequeued');
  });

  it('keep a run created twice with the same idempotency key a single run, counted once', async () => {
    const { engine } = hosted({ concurrentRuns: 1, runsPerDay: 1 });
    const one = await engine.runs.create({ packId: 'pack_demo', input }, priya, {
      idempotencyKey: 'k',
    });
    const two = await engine.runs.create({ packId: 'pack_demo', input }, priya, {
      idempotencyKey: 'k',
    });
    expect(two.id).toBe(one.id);
  });
});

describe('quotas: hard limits', () => {
  it('refuse a run over the daily limit with a clear code, and count again the next day', async () => {
    const tenant = deployment('org_acme');
    const clock = tenant.clock as FakeClock;
    const p = fakePortsForOrg(tenant, 'org_acme' as never);
    const engine = createEngine(p, { quotas: { defaults: { runsPerDay: 2 } } });
    await create(engine);
    await create(engine);
    const err = await create(engine).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({
      code: 'quota_exceeded',
      problemCode: 'quota_exceeded',
      details: { quota: 'runsPerDay', limit: 2, used: 2 },
    });
    expect((err as Error).message).toContain('limit of 2 runs a day');
    // The refused run is not counted and not stored.
    expect((await engine.quotas.usage(0)).usage.runsPerDay).toBe(2);
    expect((await p.store.runs.list()).items).toHaveLength(2);
    clock.advance(24 * 60 * 60 * 1000);
    expect((await create(engine)).status).toBe('planning');
  });

  it('refuse a run, and an upload, when storage is full, counting a replaced artifact once', async () => {
    const { engine, p } = hosted({ storageBytes: 1000 });
    // What the artifact catalog records is what storage counts.
    await p.store.artifacts.put({ id: 'art_1', size: 1000 } as never);
    await p.store.artifacts.put({ id: 'art_1', size: 1000 } as never);
    expect((await engine.quotas.usage(0)).usage.storageBytes).toBe(1000);
    await expect(create(engine)).rejects.toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'storageBytes' },
    });
    await expect(engine.quotas.assertCanStore(1)).rejects.toMatchObject({ code: 'quota_exceeded' });
  });

  it('refuse a run when this month of hosted sandbox time is used up', async () => {
    const { engine } = hosted({ sandboxMinutesPerMonth: 10 });
    await create(engine);
    await engine.quotas.recordSandboxTime(10 * 60_000);
    expect((await engine.quotas.usage(0)).usage.sandboxMinutesPerMonth).toBe(10);
    await expect(create(engine)).rejects.toMatchObject({
      details: { quota: 'sandboxMinutesPerMonth' },
    });
  });

  it('refuse a runner over the limit, and not count the one asking', async () => {
    const { engine } = hosted({ runners: 1 });
    expect(await engine.quotas.runnerRefusal(0)).toBeUndefined();
    expect((await engine.quotas.runnerRefusal(1))?.quota).toBe('runners');
  });
});

describe('quotas: defaults and local installs', () => {
  it('leave the built-in organisation unlimited whatever the defaults say', async () => {
    const { engine } = setup(authorReviewerPack(), { quotas: { defaults: { concurrentRuns: 1 } } });
    expect(engine.orgId).toBe(ORG_LOCAL);
    const runs = [await create(engine), await create(engine), await create(engine)];
    expect(runs.map((r) => r.status)).toEqual(['planning', 'planning', 'planning']);
    expect((await engine.quotas.usage(0)).limits.concurrentRuns).toBeNull();
  });

  it('let one organisation have its own limits over the default, per quota, and null means none', async () => {
    const { engine } = hosted({ concurrentRuns: 1, runsPerDay: 5 });
    await engine.quotas.set({ concurrentRuns: null }, arjun);
    const u = await engine.quotas.usage(0);
    expect(u.limits).toMatchObject({ concurrentRuns: null, runsPerDay: 5 });
    expect(u.overrides).toEqual({ concurrentRuns: null });
    expect([(await create(engine)).status, (await create(engine)).status]).toEqual([
      'planning',
      'planning',
    ]);
  });

  it('keep each organisation to its own counters and limits', async () => {
    const tenant = deployment('org_a', 'org_b');
    const a = createEngine(fakePortsForOrg(tenant, 'org_a' as never), {
      quotas: { defaults: { concurrentRuns: 1 } },
    });
    const b = createEngine(fakePortsForOrg(tenant, 'org_b' as never), {
      quotas: { defaults: { concurrentRuns: 1 } },
    });
    await create(a);
    expect((await create(b)).status).toBe('planning');
    expect((await create(a)).status).toBe('queued');
    expect((await b.quotas.usage(0)).queuedRuns).toBe(0);
  });
});
