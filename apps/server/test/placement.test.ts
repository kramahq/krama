/**
 * Placement through the server: the planner reads the hub's runners and the runner records, decides per agent, and the
 * runtime's `place` follows the decision (ADR-0035). The runners are real `LinkedRunner`s on the in-memory link.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import type { AgentDefinition, Pack, Run } from '@kramahq/contract';
import type { RunnerRecord } from '@kramahq/engine';
import { JoinTokens, RunnerHub, RunnerUnavailableError } from '@kramahq/runner-hub';
import { LinkedRunner } from '@kramahq/runner-core';
import { memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { ServerPlacementPlanner, agentPlacer, sharedServerCheck } from '../src/agents/placement.js';

const ORG = 'org_local' as const;
const me = { type: 'user', id: 'usr_me', name: 'Me' } as const;
const backends = BackendRegistry.withBuiltins();

const def = (id: string, authMode?: 'apiKey'): AgentDefinition => ({
  id,
  role: id,
  variant: 'default',
  name: id,
  description: id,
  backend: { wrapper: 'a2a-claude', ...(authMode ? { authMode } : {}) },
  skills: [],
  mcpServers: [],
  permissions: { tools: {} },
  memory: { enabled: false, scopes: [] },
  capabilities: [],
  source: { type: 'local' },
  links: {},
});
const definitions = [def('lead', 'apiKey'), def('coder')];

const pack = (over: Partial<Pack> = {}): Pack =>
  ({
    id: 'pack_p',
    orchestrator: 'lead',
    agents: {
      lead: { definition: 'lead', subAgents: [{ agent: 'coder' }] },
      coder: { definition: 'coder' },
    },
    ...over,
  }) as unknown as Pack;

const run = (o: { delegation: 'krama' | 'native'; placement?: Run['placement'] }): Run =>
  ({
    id: 'run_1',
    pack: { id: 'pack_p', version: '1', sha: 's' },
    orchestrator: { definitionId: 'lead', backend: 'a2a-claude', delegation: o.delegation },
    createdBy: me,
    ...(o.placement ? { placement: o.placement } : {}),
  }) as unknown as Run;

describe('placement through the server', () => {
  const dirs: string[] = [];
  const stop: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const s of stop.splice(0)) await s();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10 });
  });

  const setup = async (o: {
    records?: RunnerRecord[];
    laptop?: { owner?: string; signedIn?: boolean | 'unknown' } | false;
    hosted?: boolean | { relay: false };
    preferClient?: boolean;
    serverRequest?: ConstructorParameters<typeof ServerPlacementPlanner>[0]['serverRequest'];
    /** The server's own in-process runner is connected too. */
    inProcess?: boolean;
    sharedServer?: boolean;
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'krama place '));
    dirs.push(dir);
    const joinTokens = new JoinTokens();
    const hub = new RunnerHub({ joinTokens });
    stop.push(() => hub.close());
    const start = async (
      id: `rnr_${string}`,
      kind: 'client' | 'hosted' | 'inprocess',
      signedIn: boolean | 'unknown',
      runId?: string,
    ) => {
      const r = new LinkedRunner({
        runtime: {
          catalog: backends,
          ids: { next: (p) => `${p}_1` },
          clock: { now: () => new Date() },
          secrets: { resolve: async () => undefined },
          dataDir: join(dir, id),
        },
        connect: memoryConnector((t) =>
          runId
            ? hub.acceptJoin(t, joinTokens.mint({ orgId: ORG, runId, runnerId: id }, 60_000))
            : hub.accept(t, { orgId: ORG, runnerId: id, kind }),
        ),
        runner: { id, kind, version: '0.0.0', name: id },
        capabilities: {
          os: { platform: 'linux', arch: 'x64' },
          backends: [{ id: 'a2a-claude', installed: true, signedIn }],
          labels: kind === 'client' ? ['laptop'] : ['hosted'],
          capacity: { maxAgents: 4, runningAgents: 0 },
        },
      });
      stop.push(() => r.shutdown());
      await r.start();
      return r;
    };
    const laptop =
      o.laptop === false
        ? undefined
        : await start('rnr_laptop', 'client', o.laptop?.signedIn ?? true);
    if (o.inProcess) await start('rnr_server', 'inprocess', true);
    const records: RunnerRecord[] = o.records ?? [
      {
        id: 'rnr_laptop',
        orgId: ORG,
        name: 'Work laptop',
        kind: 'client',
        status: 'active',
        attachedVia: 'browser',
        ownerId: o.laptop ? (o.laptop.owner ?? 'usr_me') : 'usr_me',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    ];
    const org = {
      orgId: ORG,
      ports: { backends, ids: { next: (p: string) => `${p}_1` } },
      directory: {
        definitions: () => definitions,
        backendUsable: () => true,
        systemPrompt: () => '',
      },
    };
    const planner = new ServerPlacementPlanner({
      hub,
      backends,
      orgContext: () => org as never,
      records: async () => records,
      quotas: () => ({ sandboxRefusal: async () => undefined }),
      ...(o.hosted ? { hosted: o.hosted === true ? {} : o.hosted } : {}),
      ...(o.preferClient ? { preferClient: true } : {}),
      ...(o.serverRequest ? { serverRequest: o.serverRequest } : {}),
      ...(o.sharedServer !== undefined ? { sharedServer: async () => o.sharedServer! } : {}),
    });
    /** Takes a runner away and waits until the hub has noticed. */
    const away = async (r: LinkedRunner, id: string) => {
      await r.shutdown();
      for (let n = 0; n < 100 && hub.runner(id)?.connected; n++)
        await new Promise((res) => setTimeout(res, 10));
    };
    return { hub, planner, laptop, org, records, start, away };
  };
  const plan = (
    p: ServerPlacementPlanner,
    delegation: 'krama' | 'native',
    request?: object,
    pk: Pack = pack(),
  ) =>
    p.plan({
      orgId: ORG,
      pack: pk,
      request: request as never,
      orchestrator: run({ delegation }).orchestrator,
      caller: me,
    });

  it('puts the subscription agent on its owner’s laptop and the orchestrator hosted when relayed', async () => {
    const { planner } = await setup({ hosted: true });
    const { outcome } = await plan(planner, 'krama', { orchestrator: 'hosted' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.agents['lead']!.where).toEqual({ type: 'hosted' });
    expect(outcome.agents['coder']!.where).toMatchObject({
      type: 'runner',
      runnerId: 'rnr_laptop',
      name: 'Work laptop',
      kind: 'client',
    });
    expect(outcome.agents['coder']!.reason).toContain('subscription');
  });

  it('places native delegation across the hosted/laptop split and says the call is relayed', async () => {
    const { planner } = await setup({ hosted: true });
    const { outcome } = await plan(planner, 'native', { orchestrator: 'hosted' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.agents['lead']!.where).toEqual({ type: 'hosted' });
    expect(outcome.agents['coder']!.where).toMatchObject({ runnerId: 'rnr_laptop' });
    expect(outcome.agents['lead']!.reason).toContain(
      'Its calls to coder (on Work laptop) are relayed through Krama',
    );
    expect(outcome.agents['coder']!.reason).toContain('It is called by lead (in a hosted sandbox)');
  });

  it('refuses that split, naming both agents, when the caller’s side cannot ask for the relay', async () => {
    const { planner } = await setup({ hosted: { relay: false } });
    const { outcome } = await plan(planner, 'native', { orchestrator: 'hosted' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.refusals[0]).toMatchObject({
      reason: 'cannot_share',
      agents: ['coder', 'lead'],
    });
    expect(outcome.refusals[0]!.message).toContain('call each other directly');
  });

  it('keeps native agents together on the laptop when nothing says otherwise', async () => {
    const { planner } = await setup({ hosted: true });
    const { outcome } = await plan(planner, 'native');
    expect(outcome.ok && Object.values(outcome.agents).map((a) => a.where)).toEqual([
      expect.objectContaining({ runnerId: 'rnr_laptop' }),
      expect.objectContaining({ runnerId: 'rnr_laptop' }),
    ]);
  });

  it('does not use another person’s laptop, and says what is wrong when there is none', async () => {
    const { planner } = await setup({ laptop: { owner: 'usr_other' } });
    const { outcome } = await plan(planner, 'krama');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.refusals.map((r) => r.agents[0]).sort()).toEqual(['coder', 'lead']);
    expect(outcome.refusals[0]!.detail).toContain('belongs to someone else');
  });

  it('warns when a laptop cannot say whether it is signed in, and refuses when it is not', async () => {
    const unknown = await setup({ laptop: { signedIn: 'unknown' } });
    const ok = await plan(unknown.planner, 'krama');
    expect(ok.outcome.ok && ok.outcome.warnings[0]).toContain('could not say');
    const no = await setup({ laptop: { signedIn: false } });
    const bad = await plan(no.planner, 'krama');
    expect(bad.outcome.ok).toBe(false);
  });

  it("runs the subscription agent on one person's server, and never on a shared one", async () => {
    const own = await setup({ laptop: false, inProcess: true, sharedServer: false });
    const ok = await plan(own.planner, 'krama');
    expect(ok.outcome.ok && ok.outcome.agents['coder']!.where).toMatchObject({
      runnerId: 'rnr_server',
    });
    const shared = await setup({ laptop: false, inProcess: true, sharedServer: true });
    const { outcome } = await plan(shared.planner, 'krama');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // The orchestrator signs in with a key, so only the subscription agent is refused.
    expect(outcome.refusals.map((r) => r.agents[0])).toEqual(['coder']);
    expect(outcome.refusals[0]!.detail).toContain('not used on a shared server');
    expect(outcome.refusals[0]!.detail).toContain('needs an API key');
  });

  it('counts a server as shared once sign-in is set up or for another organisation', async () => {
    const shared = (connections: boolean) =>
      sharedServerCheck({ hasConnections: async () => connections });
    expect(await shared(false)('org_local')).toBe(false);
    expect(await shared(true)('org_local')).toBe(true);
    expect(await shared(false)('org_acme')).toBe(true);
  });

  it('merges the run’s request over the pack’s, and the deprecated hosted-packs switch under both', async () => {
    const { planner } = await setup({
      hosted: true,
      serverRequest: (p) => (p.id === 'pack_p' ? { default: 'hosted' } : undefined),
    });
    // The server wants everything hosted; the pack says the workers stay on a laptop; the run says nothing.
    const { request, outcome } = await plan(
      planner,
      'krama',
      undefined,
      pack({ placement: { agents: { coder: { labels: ['laptop'] } } } }),
    );
    expect(request).toEqual({ default: 'hosted', agents: { coder: { labels: ['laptop'] } } });
    expect(outcome.ok && outcome.agents['lead']!.where).toEqual({ type: 'hosted' });
    expect(outcome.ok && outcome.agents['coder']!.where).toMatchObject({ runnerId: 'rnr_laptop' });
  });

  it('rejects an agent id the pack does not have', async () => {
    const { planner } = await setup({});
    await expect(plan(planner, 'krama', { agents: { ghost: 'hosted' } })).rejects.toThrow(/ghost/);
  });

  describe('the runtime follows the decision', () => {
    const placer = (s: Awaited<ReturnType<typeof setup>>, current: () => Run) =>
      agentPlacer({
        planner: s.planner,
        hub: s.hub,
        orgContext: () =>
          ({ ...s.org, ports: { ...s.org.ports, packs: { get: async () => pack() } } }) as never,
        find: async () => ({ run: current(), orgId: ORG }),
        record: async (_o, _r, next) => void (placementOf = next),
      });
    let placementOf: Run['placement'];
    const spec = (key: string) => ({ placementKey: key, definition: { name: key } }) as never;

    it('starts an agent on the runner recorded for it, and a hosted one in the run’s sandbox', async () => {
      const s = await setup({ hosted: true });
      await s.start('rnr_sandbox', 'hosted', 'unknown', 'run_1');
      const { outcome } = await plan(s.planner, 'krama', { orchestrator: 'hosted' });
      if (!outcome.ok) throw new Error('refused');
      const r = run({
        delegation: 'krama',
        placement: { request: {}, agents: outcome.agents, decidedAt: 'x' },
      });
      const place = placer(s, () => r);
      const runners = s.hub.runners({ orgId: ORG });
      expect(await place(spec('coder'), runners, 'run_1')).toBe('rnr_laptop');
      expect(await place(spec('lead'), runners, 'run_1')).toBe('rnr_sandbox');
      // An agent the run's placement knows nothing of takes the default.
      expect(await place(spec('other'), runners, 'run_1')).toBeTruthy();
    });

    it('decides again when the laptop is away and nothing of the run has started, and records it', async () => {
      const s = await setup({ hosted: true });
      const second = await s.start('rnr_laptop2', 'client', true);
      s.records.push({ ...s.records[0]!, id: 'rnr_laptop2', name: 'Second laptop' });
      const { outcome } = await plan(s.planner, 'krama');
      if (!outcome.ok) throw new Error('refused');
      const r = run({
        delegation: 'krama',
        placement: { request: {}, agents: outcome.agents, decidedAt: 'x' },
      });
      const first = (outcome.agents['coder']!.where as { runnerId: string }).runnerId;
      if (first === 'rnr_laptop') await s.away(s.laptop!, first);
      else await s.away(second, first);
      const place = placer(s, () => r);
      const now = await place(spec('coder'), s.hub.runners({ orgId: ORG }), 'run_1');
      expect(now).not.toBe(first);
      expect(placementOf?.agents['coder']?.where).toMatchObject({ runnerId: now });
    });

    it('refuses with the reason when the runner is away and the run is already running there', async () => {
      const s = await setup({});
      const { outcome } = await plan(s.planner, 'krama');
      if (!outcome.ok) throw new Error('refused');
      const r = run({
        delegation: 'krama',
        placement: { request: {}, agents: outcome.agents, decidedAt: 'x' },
      });
      s.hub.bind({
        agentInstanceId: 'agt_1',
        runnerId: 'rnr_laptop',
        orgId: ORG,
        runId: 'run_1',
        endpoints: [],
        digest: 'd',
        secretRefs: [],
        credentials: {},
      });
      await s.away(s.laptop!, 'rnr_laptop');
      const place = placer(s, () => r);
      await expect(place(spec('coder'), s.hub.runners({ orgId: ORG }), 'run_1')).rejects.toThrow(
        RunnerUnavailableError,
      );
    });
  });
});
