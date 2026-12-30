import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  ControlFailure,
  ControlRequestError,
  LinkServer,
  memoryConnector,
  type ServerSession,
} from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { KeepAwake, LinkedRunner, LocalTrust, bundleDigestOf } from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));
const SLOW = process.env['KRAMA_SLOW_TESTS'] === '1';

const open: { runner: LinkedRunner; server: LinkServer; dir: string }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.runner.shutdown();
    o.server.close();
    rmSync(o.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

/**
 * A runner with a local policy and consent store, behind a control plane that serves one bundle. By default the agent's
 * command cannot be found, so a spawn that gets past the local checks fails at the start: fast, and still proof that
 * nothing stopped it. With `real`, it starts the fake agent process (slow).
 */
async function rig(
  o: {
    policy?: unknown;
    real?: boolean;
    awake?: KeepAwake;
    baseConfig?: unknown;
    common?: Record<string, unknown>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'krama local consent '));
  const trust = LocalTrust.open(join(dir, 'config'));
  trust.writePolicy(o.policy ?? {});
  const bundle = new TextEncoder().encode(
    JSON.stringify({
      definition: definition(
        o.common ? { backend: { wrapper: 'a2a-fake', common: o.common } } : {},
      ),
      // The fake backend takes no MCP servers, so the real start leaves them out.
      ...(o.real || o.common
        ? {}
        : {
            baseConfig: o.baseConfig ?? {
              json: { fake: { mcp: { gh: { command: 'npx', args: ['gh'] } } } },
            },
          }),
    }),
  );
  const digest = bundleDigestOf(bundle);
  const events: { event: string; data: unknown }[] = [];
  const server = new LinkServer({
    handlers: {
      request: (_s, req) => {
        if (req.method === 'bundle.fetch')
          return {
            digest,
            mediaType: 'application/json',
            sizeBytes: bundle.length,
            offset: 0,
            data: Buffer.from(bundle).toString('base64'),
            eof: true,
          };
        if (req.method === 'lease.renew')
          return {
            leases: (req.params as { runIds: string[] }).runIds.map((runId) => ({
              runId,
              state: 'held',
              ttlMs: 60_000,
            })),
          };
        throw new ControlFailure({
          code: 'method_not_found',
          message: req.method,
          retryable: false,
        });
      },
      event: (_s, e) => events.push({ event: e.event, data: e.data }),
    },
  });
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: join(dir, 'data'),
      resolveCommand: () =>
        o.real
          ? { command: process.execPath, args: [FAKE] }
          : { command: join(dir, 'does-not-exist'), args: [] },
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      restart: { max: 0, backoffMs: 5 },
      health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
      stopGraceMs: 1500,
    },
    connect: memoryConnector((t) =>
      server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'client' }),
    ),
    runner: { id: 'rnr_t', kind: 'client', version: '0.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 2, runningAgents: 0 },
    },
    local: { policy: trust.policy, consent: trust.consent, machine: 'Ana’s laptop' },
    backoff: { initialMs: 10, maxMs: 100 },
  });
  open.push({ runner, server, dir });
  await runner.start();
  const session: ServerSession = server.session('rnr_t')!;
  const spawn = (over: Record<string, unknown> = {}) =>
    session.request('agent.spawn', {
      orgId: 'org_local',
      runId: 'run_1',
      agentInstanceId: 'agt_1',
      bundle: {
        digest,
        kind: 'agent',
        source: { type: 'git', url: 'https://github.com/acme/agents', ref: 'main' },
      },
      backend: 'a2a-fake',
      role: 'developer',
      workspace: { mode: 'shared', key: 'run_1' },
      lease: { ttlMs: 60_000 },
      ...over,
    } as never);
  return { trust, session, spawn, digest, events, runner };
}

const refusal = async (p: Promise<unknown>): Promise<ControlRequestError['error']> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ControlRequestError);
  return (e as ControlRequestError).error;
};

describe('a runner on a person’s machine asks that person first', () => {
  it('holds a spawn for an unapproved digest, tells the control plane what it asks, and starts nothing', async () => {
    const r = await rig();
    const err = await refusal(r.spawn());
    expect(err.code).toBe('consent_required');
    expect(err.digest).toBe(r.digest);
    expect(err.consent).toMatchObject({
      name: 'Developer',
      kind: 'agent',
      machine: 'Ana’s laptop',
      source: { type: 'git', url: 'https://github.com/acme/agents', ref: 'main' },
      asks: { backend: 'a2a-fake', mcpServers: ['gh: npx gh'] },
    });
    expect(err.message).toBe(
      `Waiting for your approval on Ana’s laptop: run \`krama runner approve ${err.consent!.code}\``,
    );
    expect(r.runner.core.list()).toEqual([]);
  });

  it('does not start an agent that names a file which did not come with it, or ask about it', async () => {
    const file = { path: 'instructions/AGENT.md', data: 'eA==' };
    const named = (instructions: string, files?: unknown[]) => ({
      json: { fake: {}, memory: { instructions } },
      ...(files ? { files } : {}),
    });
    // An older server names a file on its own disk; one here may happen to have that name.
    for (const base of [
      named(FAKE),
      named(FAKE, [file]),
      named('./agent-files/other.md', [file]),
    ]) {
      const r = await rig({ baseConfig: base });
      const err = await refusal(r.spawn());
      expect(err.code).toBe('invalid_params');
      expect(err.message).toMatch(/did not send the instruction or skill files.*Update the server/);
      expect(r.trust.consent.pendingList()).toEqual([]);
    }
    const r = await rig({ baseConfig: named('./agent-files/instructions/AGENT.md', [file]) });
    expect((await refusal(r.spawn())).code).toBe('consent_required');
    expect(r.trust.consent.pendingList()[0]!.asks.files).toEqual([{ path: file.path }]);
  });

  it('holds the workspace block to the same rule, and to nothing a person could not be shown', async () => {
    const file = { path: 'instructions/AGENT.md', data: 'eA==' };
    const json = (workspace: unknown) => ({ json: { fake: {}, workspace }, files: [file] });
    for (const [workspace, why] of [
      [{ instructions: FAKE }, /did not send the instruction or skill files/],
      ['/home/ana/workspace.json', /not written in the configuration/],
      [{ directory: '/home/ana' }, /sets `directory`/],
      [{ skills: [{ git: 'https://example.com/skills' }] }, /did not come with it/],
    ] as const) {
      const r = await rig({ baseConfig: json(workspace) });
      const err = await refusal(r.spawn());
      expect(err.code).toBe('invalid_params');
      expect(err.message).toMatch(why);
      expect(r.trust.consent.pendingList()).toEqual([]);
    }
    const r = await rig({
      baseConfig: json({ instructions: './agent-files/instructions/AGENT.md' }),
    });
    expect((await refusal(r.spawn())).code).toBe('consent_required');
  });

  it('takes no other way to a file or a folder of this machine, and shows nothing it did not check', async () => {
    const tried = async (o: Parameters<typeof rig>[0]) => {
      const r = await rig(o);
      const err = await refusal(r.spawn());
      expect(r.trust.consent.pendingList()).toEqual([]);
      return err;
    };
    const common = { memory: { instructions: FAKE } };
    expect((await tried({ common })).message).toMatch(
      /did not send the instruction or skill files/,
    );
    expect((await tried({ baseConfig: { dir: tmpdir() } })).message).toMatch(/named a folder/);
    const files = [{ path: 'a\u001b[2J\nDigest: x', data: 'eA==' }];
    expect((await tried({ baseConfig: { json: { fake: {} }, files } })).message).toMatch(
      /files of Developer cannot be used/,
    );
  });

  it('asks about the tool servers of an agent that has no config of its own', async () => {
    const r = await rig({ common: { mcp: { gh: { command: 'npx', args: ['gh'] } } } });
    expect((await refusal(r.spawn())).code).toBe('consent_required');
    expect(r.trust.consent.pendingList()[0]!.asks.mcpServers).toEqual(['gh: npx gh']);
  });

  it('releases the held spawn when the person approves on the machine, and says so over the link', async () => {
    const r = await rig();
    const err = await refusal(r.spawn());
    expect(r.events.filter((e) => e.event === 'consent.updated')).toEqual([]);
    r.trust.approve(err.consent!.code);
    await until(() => r.events.some((e) => e.event === 'consent.updated'));
    expect(r.events.find((e) => e.event === 'consent.updated')!.data).toMatchObject({
      digest: r.digest,
      state: 'approved',
    });
    // The control plane tries again: this time it is not stopped by consent (the fake command does not exist).
    const again = await refusal(r.spawn());
    expect(again.code).not.toBe('consent_required');
    expect(again.code).not.toBe('policy_denied');
  });

  it('tells the control plane about a refusal too', async () => {
    const r = await rig();
    await refusal(r.spawn());
    r.trust.deny(r.digest);
    await until(() => r.events.some((e) => e.event === 'consent.updated'));
    expect(r.events.find((e) => e.event === 'consent.updated')!.data).toMatchObject({
      state: 'denied',
    });
    expect((await refusal(r.spawn())).code).toBe('policy_denied');
  });

  it('runs a digest from a trusted source with no question', async () => {
    const r = await rig({
      policy: { trustedSources: [{ type: 'git', url: 'https://github.com/acme/agents' }] },
    });
    expect((await refusal(r.spawn())).code).not.toBe('consent_required');
    expect(r.trust.listPending()).toEqual([]);
  });

  it('does not take the source’s word for a different repository', async () => {
    const r = await rig({
      policy: { trustedSources: [{ type: 'git', url: 'https://github.com/acme/agents' }] },
    });
    const err = await refusal(
      r.spawn({
        bundle: {
          digest: r.digest,
          kind: 'agent',
          source: { type: 'git', url: 'https://github.com/evil/agents' },
        },
      }),
    );
    expect(err.code).toBe('consent_required');
  });

  it('refuses a run nobody started here unless the policy accepts them, and then only approved digests', async () => {
    const off = await rig();
    const refused = await refusal(off.spawn({ unattended: true }));
    expect(refused.code).toBe('policy_denied');
    expect(refused.message).toMatch(/only runs agents while you are at it/);
    expect(off.trust.listPending()).toEqual([]);

    const on = await rig({ policy: { acceptUnattended: true } });
    const held = await refusal(on.spawn({ unattended: true }));
    expect(held.code).toBe('consent_required');
    expect(held.consent!.unattended).toBe(true);
    on.trust.approve(held.consent!.code);
    expect((await refusal(on.spawn({ unattended: true }))).code).not.toBe('consent_required');
  });

  it('says in its capabilities whether it takes unattended runs, and updates them when the policy changes', async () => {
    const r = await rig();
    expect(r.session.hello.capabilities.acceptsUnattended).toBe(false);
    r.trust.writePolicy({ acceptUnattended: true });
    await until(() => r.events.some((e) => e.event === 'runner.capabilities'));
    expect(
      (
        r.events.find((e) => e.event === 'runner.capabilities')!.data as {
          capabilities: { acceptsUnattended: boolean };
        }
      ).capabilities.acceptsUnattended,
    ).toBe(true);
  });

  it('applies the policy’s backends and overlay allow-list, and refuses all while the file is broken', async () => {
    const r = await rig({ policy: { backends: ['a2a-other'], overlayAllow: ['model'] } });
    r.trust.approveDigest(r.digest, 'Developer');
    expect((await refusal(r.spawn())).message).toMatch(/does not allow the backend/);
    expect((await refusal(r.spawn({ overlay: { config: { events: 1 } } }))).message).toMatch(
      /may not set "events"/,
    );
    writeFileSync(r.trust.policy.path, 'backends: [');
    expect((await refusal(r.spawn())).message).toMatch(/cannot be read|does not allow/);
  });

  it('gives the control plane no request that reads or changes the policy or the approvals', async () => {
    const r = await rig();
    for (const method of ['policy.get', 'policy.set', 'consent.approve', 'consent.list']) {
      // The link has no such request: it is refused before it is sent, or answered as unknown.
      await expect(r.session.request(method as never, {} as never)).rejects.toBeDefined();
    }
    // Even a spawn that claims an approved source and a code cannot approve itself.
    await refusal(r.spawn());
    expect(r.trust.listApproved()).toEqual([]);
    expect(r.trust.readPolicy().policy.acceptUnattended).toBe(false);
  });

  it.skipIf(!SLOW)('starts the agent for real once approved', async () => {
    const r = await rig({ real: true });
    const err = await refusal(r.spawn());
    r.trust.approve(err.consent!.code);
    const ok = (await r.spawn()) as { agent: { status: string } };
    expect(ok.agent.status).toBeDefined();
  });
});

describe('what the machine lets a runner upload of workspace changes', () => {
  it('is the limit of its own policy file, read when it changes, and the notice says so', async () => {
    const { trust, runner } = await rig({ policy: { uploads: { maxFileBytes: 500 } } });
    expect(runner.core.changeLimits?.maxFileBytes).toBe(500);
    expect(runner.uploadNotice.maxFileBytes).toBe(500);
    expect(runner.uploadNoticeLines.join('\\n')).toContain('500 bytes');
    trust.writePolicy({ uploads: { maxFileBytes: 200 } });
    expect(runner.core.changeLimits?.maxFileBytes).toBe(200);
  });
});
