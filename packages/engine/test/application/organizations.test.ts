import { describe, expect, it } from 'vitest';
import { ORG_LOCAL, type OrgId } from '@kramahq/contract';
import {
  DomainError,
  actingOrg,
  createTenantEngine,
  jobsAcrossOrgs,
  portsForOrg,
  requireOrgId,
  rolesIn,
  singleOrg,
  singleOrgStore,
} from '../../src/index.js';
import {
  InMemoryStore,
  RecordingExecutor,
  authorReviewerPack,
  createFakeTenantPorts,
} from '../../src/testing/index.js';
import { priya } from './helpers.js';

const OTHER = 'org_other' satisfies OrgId;
const HOUR = 3600_000;

function tenant() {
  const root = createFakeTenantPorts([authorReviewerPack()]);
  const engines = createTenantEngine(root, {}, { delivery: { sleep: async () => undefined } });
  return { root, engines, local: engines.forOrg(ORG_LOCAL), other: engines.forOrg(OTHER) };
}

async function runIn(e: ReturnType<typeof tenant>['local']) {
  const run = await e.runs.create({ packId: 'pack_demo', input: { text: 'go' } }, priya);
  return e.runs.plan(run.id);
}

describe('organisation ids and roles', () => {
  it('accepts organisation ids and refuses anything else', () => {
    expect(requireOrgId(ORG_LOCAL)).toBe(ORG_LOCAL);
    for (const bad of [undefined, '', 'run_1', 'org_', 42])
      expect(() => requireOrgId(bad)).toThrow(DomainError);
  });

  it('gives roles per organisation and none outside', () => {
    const p = {
      id: 'u_1',
      memberships: [
        { orgId: ORG_LOCAL, roles: ['admin'] },
        { orgId: OTHER, roles: ['viewer'] },
      ],
    };
    expect(rolesIn(p, ORG_LOCAL)).toEqual(['admin']);
    expect(rolesIn(p, OTHER)).toEqual(['viewer']);
    expect(rolesIn(p, 'org_third')).toEqual([]);
    expect(actingOrg(p)).toBe(ORG_LOCAL);
    expect(actingOrg(p, OTHER)).toBe(OTHER);
    expect(() => actingOrg(p, 'org_third')).toThrow(DomainError);
    expect(() => actingOrg({ id: 'u_2', memberships: [] })).toThrow(DomainError);
  });
});

describe('a tenant engine', () => {
  it('has one engine per organisation, bound to it, and refuses a missing organisation', () => {
    const { engines, local, other } = tenant();
    expect(local.orgId).toBe(ORG_LOCAL);
    expect(other.orgId).toBe(OTHER);
    expect(engines.forOrg(ORG_LOCAL)).toBe(local);
    expect(() => engines.forOrg('' as OrgId)).toThrow(DomainError);
    expect(() => engines.forOrg('run_1' as OrgId)).toThrow(DomainError);
  });

  it('keeps a run, its decisions, events, audit and record inside its organisation', async () => {
    const { local, other } = tenant();
    const run = await runIn(local);
    await local.runs.recordPhaseOutcome(run.id, 'draft', {
      status: 'success',
      reason: 'fine',
      gating: 'continue',
    });
    await local.runs.recordPhaseOutcome(run.id, 'review', {
      status: 'success',
      reason: 'fine',
      gating: 'continue',
    });
    const dec = (await local.ports.store.decisions.list({ status: ['pending'] })).items[0]!.value
      .decision;

    // The other organisation sees none of it ...
    expect(await other.ports.store.runs.get(run.id)).toBeUndefined();
    expect((await other.ports.store.runs.list()).items).toHaveLength(0);
    expect((await other.ports.store.decisions.list()).items).toHaveLength(0);
    expect(await other.ports.events.read()).toHaveLength(0);
    expect((await other.ports.store.audit.list()).items).toHaveLength(0);
    expect(await other.ports.ledger!.chains()).toEqual([]);
    // ... and cannot act on it.
    await expect(other.runs.stop(run.id, priya)).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      other.decisions.resolve(dec.id, { optionId: 'approve' }, priya),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      other.runs.sleep(run.id, { until: '2026-10-03T10:00:00.000Z' }, priya),
    ).rejects.toThrow();

    // The run's own organisation goes on as before.
    await local.decisions.resolve(dec.id, { optionId: 'approve' }, priya);
    expect((await local.ports.store.runs.get(run.id))!.value.run.status).toBe('completed');
    expect((await local.ports.ledger!.chains()).length).toBeGreaterThan(0);
  });

  it('uses only its own organisation’s packs', async () => {
    const { other } = tenant();
    await expect(
      other.runs.create({ packId: 'pack_demo', input: { text: 'go' } }, priya),
    ).rejects.toThrow();
  });

  it('runs each due job in the organisation whose queue held it, and refuses one with none', async () => {
    const { root, engines, local } = tenant();
    const run = await runIn(local);
    await local.runs.sleep(
      run.id,
      { until: new Date(root.clock.now().getTime() + HOUR).toISOString() },
      priya,
    );
    root.clock.advance(2 * HOUR);

    const jobs = jobsAcrossOrgs(root.store);
    const due = await jobs.claimDue(root.clock.now(), 10, 60_000);
    expect(due.map((j) => [j.kind, j.orgId])).toEqual([['run.wake', ORG_LOCAL]]);
    const handlers = engines.jobHandlers();
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(local.jobHandlers()).sort());
    await handlers['run.wake']!(due[0]!);
    await jobs.complete(due[0]!.id);
    expect((await local.ports.store.runs.get(run.id))!.value.run.status).toBe('running');

    const bare = { ...due[0]! };
    delete bare.orgId;
    await expect(handlers['run.wake']!(bare)).rejects.toMatchObject({ code: 'invalid_org' });
  });
});

describe('ports of one organisation', () => {
  it('share the ports that hold no tenant data, including one wired later', () => {
    const root = createFakeTenantPorts();
    const a = portsForOrg(root, ORG_LOCAL);
    const b = portsForOrg(root, OTHER);
    expect(a.orgId).toBe(ORG_LOCAL);
    expect(a.store).not.toBe(b.store);
    expect(a.clock).toBe(b.clock);
    const executor = new RecordingExecutor();
    a.executor = executor;
    expect(root.executor).toBe(executor);
    expect(b.executor).toBe(executor);
  });

  it('from an adapter that holds one organisation, refuse every other', async () => {
    const store = singleOrgStore(new InMemoryStore());
    expect(store.forOrg(ORG_LOCAL)).toBeDefined();
    expect(() => store.forOrg(OTHER)).toThrow(DomainError);
    expect((await store.organizations.list()).map((o) => o.id)).toEqual([ORG_LOCAL]);
    expect(() => singleOrg(1).forOrg('nope' as OrgId)).toThrow(DomainError);
  });
});
