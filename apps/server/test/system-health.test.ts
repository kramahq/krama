/**
 * System health: which agents each machine can run, who may see what of it, and the thing it exists for: a first run on a
 * machine where nothing was installed by hand.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  type BackendDescriptorInput,
  type MachineHealth,
  type Principal,
  type SystemHealth,
} from '@kramahq/contract';
import type { RunnerRecord } from '@kramahq/engine';
import { LinkedRunner } from '@kramahq/runner-core';
import { memoryConnector } from '@kramahq/runner-link';
import type { Capabilities } from '@kramahq/runner-protocol';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MachineHealthService } from '../src/agents/health.js';
import { lists, modelNames } from '../src/agents/models.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';

type Backend = Capabilities['backends'][number];
const ORG = 'org_local';
const AT = '2030-01-02T10:00:00.000Z';

const claude = (over: Partial<Backend> = {}): Backend =>
  ({
    id: 'a2a-claude',
    installed: true,
    signedIn: true,
    authModes: [],
    checkedAt: AT,
    checks: [
      { id: 'wrapper', label: "Krama's connection to Claude", state: 'ok' },
      { id: 'sign-in', label: 'Sign-in', state: 'ok', detail: 'Signed in' },
    ],
    ...over,
  }) as Backend;
const signedOut = claude({
  signedIn: false,
  checks: [
    { id: 'wrapper', label: "Krama's connection to Claude", state: 'ok' },
    {
      id: 'sign-in',
      label: 'Sign-in',
      state: 'problem',
      detail: 'Not signed in on this machine',
      command: 'claude auth login',
    },
  ],
});

const record = (id: string, ownerId: string): RunnerRecord => ({
  id,
  orgId: ORG,
  name: `machine of ${ownerId}`,
  kind: 'client',
  status: 'active',
  attachedVia: 'browser',
  ownerId,
  ownerName: ownerId,
  createdAt: AT,
  lastSeenAt: AT,
});

/** The service over a hub in a fake: the server's own runner, Ana's machine and Bob's, which is away. */
function rig(
  o: {
    server?: Backend[];
    ana?: Backend[];
    saved?: string[];
    shared?: boolean;
    old?: boolean;
    anaShares?: boolean;
    /** How long after `AT` it is now. */
    later?: number;
  } = {},
) {
  const info = (runnerId: string, kind: string, connected: boolean, backends: Backend[]) => ({
    runnerId,
    kind,
    connected,
    capabilities: { os: { platform: 'macos', arch: 'arm64' }, backends },
  });
  const infos = [
    info('rnr_inprocess', 'inprocess', true, o.server ?? [claude()]),
    info('rnr_ana', 'client', true, o.ana ?? [claude()]),
  ];
  const asked: {
    runner: string;
    params: { backends?: string[]; install: boolean; models?: boolean };
  }[] = [];
  let answer: Backend[] | undefined;
  const hub = {
    runners: (f: { connected?: boolean }) => infos.filter((i) => !f.connected || i.connected),
    runner: (id: string) => infos.find((i) => i.runnerId === id),
    supports: () => !o.old,
    request: async (runner: string, _m: string, params: never) => {
      asked.push({ runner, params });
      const i = infos.find((x) => x.runnerId === runner)!;
      if (answer) i.capabilities.backends = answer;
      return { backends: i.capabilities.backends };
    },
  };
  const health = new MachineHealthService({
    hub: hub as never,
    backends: BackendRegistry.withBuiltins(),
    allowedBackends: ['a2a-claude'],
    records: async () => [
      { ...record('rnr_ana', 'u_ana'), ...(o.anaShares ? { shared: true } : {}) },
      record('rnr_bob', 'u_bob'),
    ],
    secret: async (_org, name) => ((o.saved ?? []).includes(name) ? `value of ${name}` : undefined),
    sharedServer: async () => o.shared ?? false,
    now: () => new Date(Date.parse(AT) + (o.later ?? 1_000)),
  });
  return { health, asked, answers: (b: Backend[]) => (answer = b) };
}
const admin = { id: 'u_admin', admin: true };
const ana = { id: 'u_ana', admin: false };
/** Claude on a machine, or the one agent there. */
const claudeOn = (m: SystemHealth | MachineHealth, id = 'rnr_inprocess') => {
  const { agents } = 'machines' in m ? m.machines.find((x) => x.id === id)! : m;
  return agents.find((a) => a.backend === 'a2a-claude') ?? agents[0]!;
};

describe('what each person sees', () => {
  it('shows an administrator every machine, and one that is away without guessing what it has', async () => {
    const { health } = rig();
    const { machines } = await health.view(ORG, admin);
    expect(machines.map((m) => [m.id, m.kind, m.online, m.canInstall])).toEqual([
      ['rnr_inprocess', 'server', true, true],
      ['rnr_ana', 'connected', true, false],
      ['rnr_bob', 'connected', false, false],
    ]);
    expect(machines[2]).toMatchObject({ agents: [], canCheck: false, lastSeenAt: AT });
    expect(machines[0]!.os).toBe('macOS (arm64)');
  });

  it('shows anyone else their own machines, and of the server only whether each agent is ready', async () => {
    const { health } = rig({ server: [signedOut] });
    const { machines } = await health.view(ORG, ana);
    expect(machines.map((m) => m.id)).toEqual(['rnr_inprocess', 'rnr_ana']);
    expect(claudeOn(machines[0]!)).toMatchObject({ state: 'needs_sign_in' });
    expect(claudeOn(machines[0]!).checks).toBeUndefined();
    expect(machines[0]!.os).toBeUndefined();
    expect(JSON.stringify(machines[0])).not.toContain('auth login');
    expect(claudeOn(machines[1]!).checks).toHaveLength(2);
  });

  it('answers for someone else’s machine as for one that does not exist', async () => {
    const { health, asked } = rig();
    for (const machineId of ['rnr_bob', 'rnr_nobody'])
      await expect(health.check(ORG, ana, { machineId })).rejects.toMatchObject({
        code: 'not_found',
        message: `No machine ${machineId}`,
      });
    expect(asked).toEqual([]);
  });
});

describe('the models an agent can use', () => {
  const listed = (at: string, ...ids: string[]): Backend['models'] => ({
    items: ids.map((id) => ({ id })),
    default: ids[0]!,
    at,
  });
  const names = (m: { models: { id: string }[] }) => m.models.map((x) => x.id);

  it('are what the provider lists, on the server and on the machines a person’s agents can run on', async () => {
    const o = {
      server: [claude({ models: listed(AT, 'opus-9', 'sonnet-9') })],
      ana: [claude({ models: listed(AT, 'opus-9', 'only-ana') })],
    };
    const { health, asked } = rig(o);
    const ofAna = await health.models(ORG, ana, 'a2a-claude');
    expect(ofAna).toMatchObject({
      backend: 'a2a-claude',
      source: 'provider',
      auto: { model: 'opus-9' },
      models: [
        { id: 'opus-9', machines: ['rnr_inprocess', 'rnr_ana'] },
        { id: 'sonnet-9', machines: ['rnr_inprocess'] },
        { id: 'only-ana', machines: ['rnr_ana'] },
      ],
      machines: [
        { id: 'rnr_inprocess', name: 'This server', kind: 'server', at: AT },
        { id: 'rnr_ana', name: 'machine of u_ana', kind: 'connected', at: AT },
      ],
    });
    // Someone else's machine is not where an administrator's agents run, so its account is nobody else's business.
    expect(names(await health.models(ORG, admin, 'a2a-claude'))).toEqual(['opus-9', 'sonnet-9']);
    expect(
      names(await rig({ ...o, anaShares: true }).health.models(ORG, admin, 'a2a-claude')),
    ).toContain('only-ana');
    expect(asked).toEqual([]);
  });

  it('are asked for again only where a person wants it, and that waits for the answer', async () => {
    const { health, asked, answers } = rig({ server: [claude({ models: listed(AT, 'old') })] });
    answers([claude({ models: listed(AT, 'new') })]);
    expect(names(await health.models(ORG, admin, 'a2a-claude'))).toEqual(['old']);
    expect(names(await health.models(ORG, admin, 'a2a-claude', true))).toEqual(['new']);
    expect(asked).toEqual([
      {
        runner: 'rnr_inprocess',
        params: { backends: ['a2a-claude'], install: false, models: true },
      },
    ]);
  });

  it('are waited for when there is no list yet, because a person may just have signed in', async () => {
    const { health, asked, answers } = rig({ server: [signedOut], later: 20_000 });
    answers([claude({ models: listed(AT, 'opus-9') })]);
    expect(names(await health.models(ORG, admin, 'a2a-claude'))).toEqual(['opus-9']);
    expect(asked.map((a) => a.params.models)).toEqual([true]);
  });

  it('are not asked for at each look where the account has none', async () => {
    const problem = { code: 'empty', message: 'This account has no list.' };
    const { health, asked } = rig({
      server: [claude({ models: { items: [], problem, at: AT } })],
      later: 20_000,
    });
    expect((await health.models(ORG, admin, 'a2a-claude')).machines[0]!.problem).toEqual(problem);
    expect(asked).toEqual([]);
  });

  it('that are an hour old are shown at once, and renewed behind that', async () => {
    const { health, asked } = rig({
      server: [claude({ models: listed(AT, 'opus-9') })],
      later: 61 * 60_000,
    });
    expect(names(await health.models(ORG, admin, 'a2a-claude'))).toEqual(['opus-9']);
    expect(asked).toEqual([
      { runner: 'rnr_inprocess', params: { backends: ['a2a-claude'], install: false } },
    ]);
  });

  it('are names that should work where there is no list, with why', async () => {
    const why = async (server: Backend) => {
      const m = await rig({ server: [server] }).health.models(ORG, admin, 'a2a-claude');
      expect(m).toMatchObject({ source: 'suggested', auto: {} });
      expect(names(m)).toEqual(['opus', 'sonnet', 'haiku']);
      return m.machines[0]!.problem!;
    };
    const problem = { code: 'signed-out', message: 'Claude is not signed in on this machine.' };
    expect(await why(claude({ models: { items: [], problem, at: AT } }))).toEqual(problem);
    expect((await why(claude({ installed: false, onDemand: true }))).code).toBe('not-installed');
    expect(await why(claude({ version: '1.5.0' }))).toMatchObject({
      code: 'too-old',
      message: expect.stringContaining('a2a-claude 1.5.0'),
    });
    // A runner from before the lists says nothing about them.
    expect((await why(claude({ version: '1.6.0' }))).message).toMatch(/Update it/);
  });

  it('are those of an agent this instance allows', async () => {
    await expect(rig().health.models(ORG, admin, 'a2a-codex')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('are asked for with what an agent on the server would sign in with', async () => {
    const as = (o: Parameters<typeof rig>[0]) => rig(o).health.credentialsFor(ORG, 'a2a-claude');
    expect(await as({ saved: ['ANTHROPIC_API_KEY'] })).toEqual({
      ANTHROPIC_API_KEY: 'value of ANTHROPIC_API_KEY',
    });
    expect(await as({ saved: ['ANTHROPIC_API_KEY'], shared: true })).toHaveProperty(
      'ANTHROPIC_API_KEY',
    );
    // One person's own server uses its login; a shared one never does.
    expect(await as({})).toBeUndefined();
    expect(await as({ shared: true })).toBe('none');
  });
});

describe('a model an agent names', () => {
  const listed = {
    items: [{ id: 'opus', resolvesTo: 'claude-opus-9' }, { id: 'claude-sonnet-8' }],
    default: 'claude-haiku-9',
  };

  it('is one of the provider’s by its own name, or by what a moving name stands for', () => {
    for (const m of ['opus', 'claude-opus-9', 'claude-sonnet-8', 'opus[1m]', 'claude-haiku-9'])
      expect(lists(listed, m), m).toBe(true);
    for (const m of ['auto', 'default', '']) expect(lists(listed, m), m).toBe(true);
    for (const m of ['claude-opus-4', 'sonnet']) expect(lists(listed, m), m).toBe(false);
  });

  it('is chosen from the provider’s list once there is one', () => {
    expect(modelNames(['auto', 'sonnet'], undefined)).toEqual(['auto', 'sonnet']);
    expect(modelNames(['auto', 'sonnet'], { items: [] })).toEqual(['auto', 'sonnet']);
    expect(modelNames(['auto', 'sonnet'], listed)).toEqual(['auto', 'opus', 'claude-sonnet-8']);
  });
});

describe('looking again and installing', () => {
  it('asks the machine about that agent and answers with what it found now', async () => {
    const { health, asked, answers } = rig({ ana: [signedOut] });
    expect(claudeOn(await health.view(ORG, ana), 'rnr_ana').state).toBe('needs_sign_in');
    answers([claude()]);
    const m = await health.check(ORG, ana, { machineId: 'rnr_ana', backend: 'a2a-claude' });
    expect(claudeOn(m)).toMatchObject({ state: 'ready', summary: 'Installed and signed in' });
    expect(asked).toEqual([
      { runner: 'rnr_ana', params: { backends: ['a2a-claude'], install: false } },
    ]);
  });

  it('installs on the server for an administrator only, and never on a connected machine', async () => {
    const { health, asked } = rig();
    const install = (who: typeof ana, machineId: string) =>
      health.check(ORG, who, { machineId, backend: 'a2a-claude', install: true });
    await expect(install(ana, 'rnr_inprocess')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(install(admin, 'rnr_ana')).rejects.toMatchObject({ code: 'conflict' });
    expect(asked).toEqual([]);
    await install(admin, 'rnr_inprocess');
    expect(asked[0]!.params.install).toBe(true);
  });

  it('says why a machine cannot be asked: it is away, or its Krama is too old', async () => {
    await expect(rig().health.check(ORG, admin, { machineId: 'rnr_bob' })).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(
      rig({ old: true }).health.check(ORG, admin, { machineId: 'rnr_ana' }),
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/too old/) });
    // What an older runner reported when it connected is still shown.
    const before = claude({ signedIn: false });
    delete before.checks;
    const seen = await rig({ old: true, ana: [before] }).health.view(ORG, admin);
    expect(claudeOn(seen, 'rnr_ana')).toMatchObject({ state: 'needs_sign_in' });
  });

  it('asks again before a run only the machines that said they could not run it', async () => {
    const { health, asked } = rig({ server: [signedOut] });
    await health.refreshFor(ORG, new Set(['a2a-claude']));
    expect(asked.map((a) => a.runner)).toEqual(['rnr_inprocess']);
    await health.refreshFor(ORG, new Set(['a2a-codex']));
    expect(asked).toHaveLength(1);
  });
});

describe('how an agent on the server signs in', () => {
  it('counts a credential saved in Krama before the machine’s own login, on the server only', async () => {
    const { health } = rig({
      server: [signedOut],
      ana: [signedOut],
      saved: ['ANTHROPIC_API_KEY'],
    });
    const view = await health.view(ORG, admin);
    expect(claudeOn(view)).toMatchObject({ state: 'ready' });
    expect(claudeOn(view).checks!.find((c) => c.id === 'sign-in')!.detail).toBe(
      'ANTHROPIC_API_KEY is saved under Credentials. It was not tried',
    );
    expect(claudeOn(view, 'rnr_ana').state).toBe('needs_sign_in');
    expect(await health.savedKey(ORG, 'a2a-claude')).toBe('ANTHROPIC_API_KEY');
    expect(await health.savedKey(ORG, 'a2a-codex')).toBeUndefined();
  });

  it('never counts the machine’s login where several people use the server', async () => {
    const view = await rig({ shared: true }).health.view(ORG, admin);
    expect(claudeOn(view)).toMatchObject({ state: 'needs_sign_in' });
    expect(claudeOn(view).checks!.find((c) => c.id === 'sign-in')!.detail).toMatch(
      /Several people use this server/,
    );
    expect(claudeOn(view, 'rnr_ana').state).toBe('ready');
  });
});

describe('over HTTP', () => {
  const TOKEN = 'test-token-0123456789abcdef';
  let home: string;
  let krama: Krama;
  let laptop: LinkedRunner;
  const apps: Record<string, FastifyInstance> = {};
  const call = (who: string, method: 'GET' | 'POST', path: string, body?: object) =>
    apps[who]!.inject({
      method,
      url: `${API_BASE_PATH}${path}`,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(body ? { payload: body } : {}),
    });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'krama-health-'));
    krama = await createKrama({ home, packs: [], definitions: [] });
    for (const [name, role] of [
      ['ana', 'operator'],
      ['bob', 'operator'],
      ['eve', 'viewer'],
    ] as const) {
      apps[name] = await buildApi({
        krama,
        config: loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} }),
        validateResponses: true,
        autoStartRuns: false,
        principal: {
          id: `u_${name}`,
          name,
          memberships: [{ orgId: ORG, roles: [role] }],
          permissions: [],
        } satisfies Principal,
      });
      await apps[name]!.ready();
    }
    await krama.identity.runners.forOrg(ORG).put(record('rnr_laptop', 'u_ana'));
    let found: Backend[] = [signedOut];
    laptop = new LinkedRunner({
      runtime: {
        catalog: BackendRegistry.withBuiltins(),
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: join(home, 'laptop'),
      },
      connect: memoryConnector((t) =>
        krama.runners.hub.accept(t, { orgId: ORG, runnerId: 'rnr_laptop', kind: 'client' }),
      ),
      runner: { id: 'rnr_laptop', kind: 'client', version: '1.0.0' },
      capabilities: {
        os: { platform: 'macos', arch: 'arm64' },
        backends: found,
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
      backends: { check: async () => (found = [claude()]) },
    });
    await laptop.start();
  }, 60_000);
  afterAll(async () => {
    await laptop?.shutdown();
    for (const a of Object.values(apps)) await a.close();
    await krama?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });

  it('shows a machine its owner connected, and what it finds once they signed in', async () => {
    const view = (await call('ana', 'GET', '/system-health')).json() as SystemHealth;
    expect(claudeOn(view, 'rnr_laptop').state).toBe('needs_sign_in');
    const res = await call('ana', 'POST', '/system-health/check', { machineId: 'rnr_laptop' });
    expect(res.statusCode, res.body).toBe(200);
    expect(claudeOn(res.json() as MachineHealth).state).toBe('ready');
    // The hub keeps it, so everyone who looks (placement too) goes by what was found last.
    const later = (await call('ana', 'GET', '/system-health')).json() as SystemHealth;
    expect(claudeOn(later, 'rnr_laptop').state).toBe('ready');
  });

  it('keeps it from everyone else, and the page from a viewer', async () => {
    const view = (await call('bob', 'GET', '/system-health')).json() as SystemHealth;
    expect(view.machines.map((m) => m.kind)).toEqual(['server']);
    expect(
      (await call('bob', 'POST', '/system-health/check', { machineId: 'rnr_laptop' })).statusCode,
    ).toBe(404);
    expect((await call('eve', 'GET', '/system-health')).statusCode).toBe(403);
    const install = { machineId: 'rnr_laptop', backend: 'a2a-claude', install: true };
    expect((await call('ana', 'POST', '/system-health/check', install)).statusCode).toBe(409);
    expect(
      (await call('ana', 'POST', '/system-health/check', { ...install, backend: undefined }))
        .statusCode,
    ).toBe(422);
  });
});

// A `npm` in a fake, which only a shell can be; the wrapper it "downloads" is the scripted demo agent.
describe.skipIf(process.platform === 'win32')('a first run where nothing was installed', () => {
  const AGENT = fileURLToPath(new URL('../dist/demo/agent.js', import.meta.url));
  const PATH = process.env['PATH'];
  let home: string;
  let krama: Krama | undefined;
  afterEach(async () => {
    process.env['PATH'] = PATH;
    await krama?.close();
    krama = undefined;
    rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });

  const script = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  /** A machine with node and that npm, and nothing else. */
  const start = async (signedIn: boolean, npm: string[] = []) => {
    home = mkdtempSync(join(tmpdir(), 'krama-first-'));
    const bin = join(home, 'bin');
    const status = `{"loggedIn": ${signedIn}}`;
    script(join(bin, 'node'), `exec "${process.execPath}" "$@"`);
    script(
      join(bin, 'npm'),
      [
        'if [ "$1" = "--version" ]; then echo 11.0.0; exit 0; fi',
        `echo "$@" >> "${home}/npm.log"`,
        ...npm,
        'mkdir -p node_modules/.bin node_modules/demo-program',
        `printf '#!/bin/sh\\nexec node "${AGENT}" "$@"\\n' > node_modules/.bin/krama-demo-agent`,
        `printf '#!/bin/sh\\necho ${JSON.stringify(status)}\\n' > node_modules/demo-program/demo`,
        'chmod +x node_modules/.bin/krama-demo-agent node_modules/demo-program/demo',
      ].join('\n'),
    );
    process.env['PATH'] = [bin, '/usr/bin', '/bin'].join(delimiter);
    const backends = new BackendRegistry();
    backends.register(
      {
        ...DEMO_BACKEND,
        package: { ...DEMO_BACKEND.package, version: '1.0.0' },
        providerCli: { name: 'Demo', bin: 'krama-demo-program', shipped: ['demo-program/demo'] },
        signIn: {
          check: { args: ['status'], signedIn: 'true', signedOut: 'false' },
          login: ['login'],
          help: 'Sign in to the demo.',
        },
        auth: {
          default: 'subscriptionLogin',
          modes: [{ mode: 'subscriptionLogin', description: 'login', confirmed: true }],
        },
      } as BackendDescriptorInput,
      'user',
    );
    const notices: string[] = [];
    krama = await createKrama({
      home,
      packs: [DEMO_PACK],
      definitions: DEMO_DEFINITIONS,
      backends,
      policy: {
        defaultOrchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-demo' },
      },
      wrappersDir: join(home, 'wrappers'),
      onNotice: (l) => notices.push(l),
    });
    return { krama, notices };
  };
  const run = (k: Krama) =>
    k.engine.runs.create(
      { packId: DEMO_PACK.id, input: { text: 'Write release notes' } },
      { type: 'user', id: 'usr_me', name: 'Me' },
    );

  it('fetches the agent tools by itself, once, and the run gets to its approval', async () => {
    const { krama: k, notices } = await start(true);
    const before = await k.machineHealth.view(ORG, admin);
    expect(claudeOn(before)).toMatchObject({ state: 'first_use' });

    const { id } = await run(k);
    await k.startRun((await k.ports.store.runs.get(id))!.value.run);
    await vi.waitFor(
      async () =>
        expect((await k.ports.store.runs.get(id))!.value.run.status).toBe('awaiting_decision'),
      { timeout: 45_000, interval: 200 },
    );
    expect(notices.filter((n) => n.startsWith('Installing krama-demo-agent 1.0.0'))).toHaveLength(
      1,
    );
    expect(claudeOn(await k.machineHealth.view(ORG, admin))).toMatchObject({ state: 'ready' });
    await k.engine.runs.stop(id, { type: 'user', id: 'usr_me', name: 'Me' });
  }, 60_000);

  it('closes at once while a tool is downloading, and the run is there to go on with at the next start', async () => {
    const { krama: k } = await start(true, ['sleep 120']);
    const { id } = await run(k);
    await k.startRun((await k.ports.store.runs.get(id))!.value.run);
    await vi.waitFor(() => expect(existsSync(join(home, 'npm.log'))).toBe(true), {
      timeout: 20_000,
    });
    const from = Date.now();
    await k.close();
    expect(Date.now() - from).toBeLessThan(15_000);
    expect(readdirSync(join(home, 'wrappers'))).toEqual([]);

    // Not blocked: the machine did nothing wrong, it was only switched off.
    krama = await createKrama({
      home,
      packs: [DEMO_PACK],
      definitions: DEMO_DEFINITIONS,
      recovery: 'manual',
    });
    expect((await krama.ports.store.runs.get(id))!.value.run.status).toBe('interrupted');
  }, 60_000);

  it('refuses the run with the reason and the way out when nobody is signed in', async () => {
    const { krama: k } = await start(false);
    await k.prefetchAgents(ORG, [DEMO_PACK]);
    await k.machineHealth.check(ORG, admin, { machineId: 'rnr_inprocess' });
    await expect(run(k)).rejects.toThrow(
      /not signed in on this server.*System health page says how/,
    );
    const m = claudeOn(await k.machineHealth.view(ORG, admin));
    expect(m).toMatchObject({ state: 'needs_sign_in', summary: 'Installed, but not signed in' });
    expect(m.checks!.find((c) => c.id === 'sign-in')!.command).toMatch(
      /demo-program\/demo" login$/,
    );
  }, 60_000);
});
