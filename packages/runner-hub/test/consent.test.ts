import type { SpawnSpec } from '@kramahq/engine';
import { ControlFailure, RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteAgentRuntime, RunnerHub, runConsentOf, type ConsentWait } from '../src/index.js';

const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const consent = {
  code: '7KQ-2PD',
  name: 'Reviewer',
  kind: 'agent' as const,
  machine: 'Ana’s laptop',
  asks: { backend: 'a2a-claude', mcpServers: ['gh: npx gh'], tools: [], secrets: [] },
};

/** A runner that holds the first spawn for consent and starts the agent on the second. */
async function rig(o: { consentWaitMs?: number; unattended?: boolean } = {}) {
  const hub = new RunnerHub();
  const spawns: { unattended: boolean }[] = [];
  let digest = '';
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_a', runnerId: 'rnr_x', kind: 'client' }),
    ),
    runner: { id: 'rnr_x' as `rnr_${string}`, kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    handlers: {
      request: (req) => {
        if (req.method !== 'agent.spawn') throw new Error(req.method);
        const p = req.params as never as {
          unattended: boolean;
          agentInstanceId: string;
          runId: string;
          backend: string;
          role: string;
          bundle: { digest: string };
        };
        spawns.push({ unattended: p.unattended });
        digest = p.bundle.digest;
        if (spawns.length === 1)
          throw new ControlFailure({
            code: 'consent_required',
            message:
              'Waiting for your approval on Ana’s laptop: run `krama runner approve 7KQ-2PD`',
            retryable: false,
            digest: digest as `sha256:${string}`,
            consent: { ...consent, ...(p.unattended ? { unattended: true } : {}) },
          });
        return {
          agent: {
            agentInstanceId: p.agentInstanceId,
            runId: p.runId,
            digest,
            backend: p.backend,
            role: p.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
            restarts: 0,
          },
          alreadyRunning: false,
        };
      },
    },
  });
  links.push(link);
  await link.start();
  const told: ConsentWait[] = [];
  const rt = new RemoteAgentRuntime({
    hub,
    orgId: 'org_a',
    ids: { next: (p) => `${p}_1` },
    endpoints: () => ({}),
    onConsent: (e) => told.push(e),
    ...(o.consentWaitMs !== undefined ? { consentWaitMs: o.consentWaitMs } : {}),
    ...(o.unattended ? { unattended: () => true } : {}),
  });
  const spec = {
    definition: {
      id: 'reviewer/default',
      role: 'reviewer',
      name: 'Reviewer',
      description: 'Reviews',
      backend: { wrapper: 'a2a-claude' },
    },
    workspace: { mode: 'shared', key: 'run_1' },
    assignment: { runId: 'run_1' },
  } as SpawnSpec;
  const approve = async (state: 'approved' | 'denied') => {
    await link.emit('consent.updated', {
      digest: digest as `sha256:${string}`,
      state,
      at: new Date().toISOString(),
    });
  };
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 3000;
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };
  return { rt, spec, told, spawns, approve, until, link, hub };
}

describe('a spawn held for approval on the runner’s machine', () => {
  it('tells the run, waits, and starts the agent when the person approves there', async () => {
    const t = await rig();
    const started = t.rt.spawn(t.spec);
    await t.until(() => t.told.length === 1);
    expect(t.told[0]).toMatchObject({
      state: 'waiting',
      runId: 'run_1',
      runnerId: 'rnr_x',
      message: expect.stringContaining('krama runner approve 7KQ-2PD'),
    });
    expect(t.told[0]!.digest).toMatch(DIGEST_RE);
    await t.approve('approved');
    const agent = await started;
    expect(agent.status).toBe('idle');
    expect(t.spawns).toHaveLength(2);
    expect(t.told.map((x) => x.state)).toEqual(['waiting', 'approved']);
    expect(runConsentOf(t.told[1]!)).toEqual(['run_1', undefined]);
  });

  it('records what the run shows, from what the runner said', () => {
    const [runId, c] = runConsentOf(
      {
        state: 'waiting',
        runId: 'run_1',
        runnerId: 'rnr_x',
        agentInstanceId: 'agt_1',
        digest: `sha256:${'a'.repeat(64)}`,
        consent,
        message: 'm',
      },
      '2026-01-01T00:00:00.000Z',
    );
    expect(runId).toBe('run_1');
    expect(c).toMatchObject({
      code: '7KQ-2PD',
      machine: 'Ana’s laptop',
      since: '2026-01-01T00:00:00.000Z',
      asks: { backend: 'a2a-claude', mcpServers: ['gh: npx gh'] },
    });
  });

  it('fails with a plain sentence when the person declines', async () => {
    const t = await rig();
    const started = t.rt.spawn(t.spec).catch((e: unknown) => e);
    await t.until(() => t.told.length === 1);
    await t.approve('denied');
    const e = (await started) as Error & { code: string };
    expect(e.code).toBe('policy_denied');
    expect(e.message).toBe('You declined Reviewer on Ana’s laptop, so it was not started.');
    expect(t.spawns).toHaveLength(1);
  });

  it('fails with the same words as the run shows when nobody answers in time', async () => {
    const t = await rig({ consentWaitMs: 30 });
    const e = (await t.rt.spawn(t.spec).catch((x: unknown) => x)) as Error & { code: string };
    expect(e.code).toBe('consent_required');
    expect(e.message).toContain('krama runner approve 7KQ-2PD');
    expect(t.told.map((x) => x.state)).toEqual(['waiting', 'timed_out']);
  });

  it('marks an unattended run on the spawn, and never waits for a person who is not there', async () => {
    const t = await rig({ unattended: true });
    const e = (await t.rt.spawn(t.spec).catch((x: unknown) => x)) as Error & { code: string };
    expect(e.code).toBe('consent_required');
    expect(t.spawns).toEqual([{ unattended: true }]);
    expect(t.told.map((x) => x.state)).toEqual(['timed_out']);
  });
});
