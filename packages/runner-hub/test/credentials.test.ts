import type { BackendAuth } from '@kramahq/contract';
import { DomainError, type SpawnSpec } from '@kramahq/engine';
import { ControlRequestError, RunnerLink, memoryConnector } from '@kramahq/runner-link';
import type { RunnerKind } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteAgentRuntime, RunnerHub, SecretBroker, type BrokerRecord } from '../src/index.js';

const capabilities = {
  os: { platform: 'linux' as const, arch: 'x64' },
  backends: [],
  labels: [],
  capacity: { maxAgents: 4, runningAgents: 0 },
};
const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

async function connect(hub: RunnerHub, id: string, kind: RunnerKind, orgId = 'org_a') {
  const link = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId, runnerId: id, kind })),
    runner: { id: id as `rnr_${string}`, kind, version: '1.0.0' },
    capabilities,
  });
  links.push(link);
  await link.start();
  return link;
}

const STORE: Record<string, string> = {
  'org_a/anthropic-key': 'sk-ant-value-of-org-a-key',
  'org_a/other-key': 'value-of-other-key-a',
  'org_b/anthropic-key': 'sk-ant-value-of-org-b-key',
};

function rig() {
  const masked: string[] = [];
  const records: BrokerRecord[] = [];
  const hub = new RunnerHub({
    broker: new SecretBroker({
      store: async (org, ref) => STORE[`${org}/${ref}`],
      mask: (v) => masked.push(v),
      record: (r) => records.push(r),
    }),
  });
  const bind = (over: Partial<Parameters<RunnerHub['bind']>[0]> = {}) =>
    hub.bind({
      agentInstanceId: 'agt_1',
      runnerId: 'rnr_h',
      orgId: 'org_a',
      runId: 'run_1',
      endpoints: [],
      digest: `sha256:${'0'.repeat(64)}`,
      secretRefs: ['anthropic-key', 'absent-key'],
      credentials: {},
      ...over,
    });
  return { hub, masked, records, bind };
}
const ask = (
  link: RunnerLink,
  over: Partial<{ runId: string; agentInstanceId: string; refs: string[] }> = {},
) =>
  link.request('secret.request', {
    runId: 'run_1' as never,
    agentInstanceId: 'agt_1' as never,
    refs: ['anthropic-key'],
    ...over,
  });
const code = async (p: Promise<unknown>) =>
  p.then(
    () => 'answered',
    (e: unknown) => (e instanceof ControlRequestError ? e.error.code : String(e)),
  );

describe('the secret broker answers one agent of one run on a hosted runner, from its own organisation', () => {
  it('hands over the values the spawn named, masks them and records the references, never the values', async () => {
    const { hub, bind, masked, records } = rig();
    const link = await connect(hub, 'rnr_h', 'hosted');
    bind();
    const r = await ask(link, { refs: ['anthropic-key', 'absent-key'] });
    expect(r.secrets).toEqual([{ ref: 'anthropic-key', secretValue: 'sk-ant-value-of-org-a-key' }]);
    expect(r.missing).toEqual(['absent-key']);
    expect(masked).toEqual(['sk-ant-value-of-org-a-key']);
    expect(records).toEqual([
      {
        orgId: 'org_a',
        runnerId: 'rnr_h',
        runId: 'run_1',
        agentInstanceId: 'agt_1',
        issued: ['anthropic-key'],
        missing: ['absent-key'],
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('sk-ant');
  });

  it('serves a reference the spawn did not name to no one', async () => {
    const { hub, bind } = rig();
    const link = await connect(hub, 'rnr_h', 'hosted');
    bind();
    expect(await code(ask(link, { refs: ['other-key'] }))).toBe('forbidden');
  });

  it('serves another run, another agent, another runner, a stopped agent and another organisation to no one', async () => {
    const { hub, bind } = rig();
    const mine = await connect(hub, 'rnr_h', 'hosted');
    const other = await connect(hub, 'rnr_h2', 'hosted');
    bind();
    expect(await code(ask(mine, { runId: 'run_2' }))).toBe('forbidden');
    expect(await code(ask(mine, { agentInstanceId: 'agt_nobody' }))).toBe('forbidden');
    expect(await code(ask(other))).toBe('forbidden');
    hub.setStopped('agt_1', true);
    expect(await code(ask(mine))).toBe('forbidden');
    hub.setStopped('agt_1', false);
    // A hosted runner of organisation B cannot ask for what is bound for organisation A.
    const foreign = await connect(hub, 'rnr_f', 'hosted', 'org_b');
    bind({ agentInstanceId: 'agt_f', runnerId: 'rnr_f', orgId: 'org_a' });
    expect(await code(ask(foreign, { agentInstanceId: 'agt_f' }))).toBe('forbidden');
  });

  it("resolves from the binding's own organisation: two organisations, one reference name, two values", async () => {
    const { hub, bind } = rig();
    const a = await connect(hub, 'rnr_h', 'hosted', 'org_a');
    const b = await connect(hub, 'rnr_hb', 'hosted', 'org_b');
    bind();
    bind({ agentInstanceId: 'agt_b', runnerId: 'rnr_hb', orgId: 'org_b' });
    expect((await ask(a)).secrets[0]!.secretValue).toBe('sk-ant-value-of-org-a-key');
    expect((await ask(b, { agentInstanceId: 'agt_b' })).secrets[0]!.secretValue).toBe(
      'sk-ant-value-of-org-b-key',
    );
  });

  it('never sends a value to a client or an in-process runner', async () => {
    const { hub, bind, masked } = rig();
    const client = await connect(hub, 'rnr_c', 'client');
    const local = await connect(hub, 'rnr_i', 'inprocess');
    bind({ agentInstanceId: 'agt_c', runnerId: 'rnr_c' });
    bind({ agentInstanceId: 'agt_i', runnerId: 'rnr_i' });
    expect(await code(ask(client, { agentInstanceId: 'agt_c' }))).toBe('secret_values_forbidden');
    expect(await code(ask(local, { agentInstanceId: 'agt_i' }))).toBe('secret_values_forbidden');
    expect(masked).toEqual([]);
  });

  it('refuses everything when no broker is configured', async () => {
    const hub = new RunnerHub();
    const link = await connect(hub, 'rnr_h', 'hosted');
    expect(await code(ask(link))).toBe('secret_values_forbidden');
  });
});

describe('placement: the runtime refuses a subscription login on a hosted runner before sending anything', () => {
  const claude: BackendAuth = {
    default: 'subscriptionLogin',
    modes: [
      { mode: 'subscriptionLogin', description: 'login', env: [], options: [], confirmed: true },
      {
        mode: 'apiKey',
        description: 'key',
        env: ['ANTHROPIC_API_KEY'],
        options: [],
        confirmed: true,
      },
    ],
  };
  const spec = (authMode?: 'apiKey' | 'subscriptionLogin'): SpawnSpec =>
    ({
      definition: {
        id: 'reviewer/default',
        role: 'reviewer',
        name: 'Reviewer',
        description: 'Reviews',
        backend: { wrapper: 'a2a-claude', ...(authMode ? { authMode } : {}) },
      },
      workspace: { mode: 'shared', key: 'run_1' },
      assignment: { runId: 'run_1' },
    }) as SpawnSpec;

  const runtimeOn = async (kind: RunnerKind, shared = false) => {
    const hub = new RunnerHub();
    await connect(hub, 'rnr_x', kind, 'org_a');
    const requests: string[] = [];
    const orig = hub.request.bind(hub);
    hub.request = ((...a: Parameters<typeof orig>) => {
      requests.push(String(a[1]));
      return orig(...a);
    }) as typeof hub.request;
    const rt = new RemoteAgentRuntime({
      hub,
      orgId: 'org_a',
      ids: { next: (p) => `${p}_1` },
      endpoints: () => ({}),
      backendAuth: (b) => (b === 'a2a-claude' ? claude : undefined),
      sharedServer: async () => shared,
    });
    return { rt, requests, hub };
  };

  it.each(['subscriptionLogin', undefined] as const)(
    'refuses a hosted runner when the mode is %s, naming the agent',
    async (mode) => {
      const { rt, requests, hub } = await runtimeOn('hosted');
      const e = await rt.spawn(spec(mode)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DomainError);
      expect((e as DomainError).code).toBe('credential_not_allowed');
      expect((e as Error).message).toContain('Reviewer');
      expect(requests).toEqual([]);
      expect(hub.binding('agt_1')).toBeUndefined();
    },
  );

  it.each(['subscriptionLogin', undefined] as const)(
    'refuses the in-process runner of a shared server when the mode is %s',
    async (mode) => {
      const { rt, requests } = await runtimeOn('inprocess', true);
      const e = await rt.spawn(spec(mode)).catch((x: unknown) => x);
      expect((e as DomainError).code).toBe('credential_not_allowed');
      expect((e as Error).message).toContain('not used on a shared server');
      expect(requests).toEqual([]);
    },
  );

  it('does not refuse a client runner, nor an API key on a hosted one (the spawn goes out)', async () => {
    for (const [kind, mode] of [
      ['client', undefined],
      ['inprocess', 'subscriptionLogin'],
      ['hosted', 'apiKey'],
      // A shared server's own runner still takes a key; a person's machine is not the server's.
      ['inprocess-shared', 'apiKey'],
      ['client-shared', undefined],
    ] as const) {
      const shared = kind.endsWith('-shared');
      const { rt, requests } = await runtimeOn(kind.replace('-shared', '') as RunnerKind, shared);
      // The fake runner never answers `agent.spawn`; that it was sent is what shows the rule let it through.
      const e = await Promise.race([
        rt.spawn(spec(mode)).catch((x: unknown) => x),
        new Promise((r) => setTimeout(() => r('sent'), 100)),
      ]);
      expect(e instanceof DomainError && e.code === 'credential_not_allowed', `${kind}`).toBe(
        false,
      );
      expect(requests, `${kind}`).toContain('agent.spawn');
    }
  });
});
