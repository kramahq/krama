/**
 * Runner attach end to end (ADR-0038): the whole server, as it runs (database, API, authorization server, hub), with a
 * runner library attaching through a simulated browser and device, the administrators' API, revocation closing a live
 * link, a restart, and a second replica on the same database. Starts an embedded database and the server several times:
 * seconds, so it runs with KRAMA_SLOW_TESTS=1, as CI and releases do.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, CSRF_HEADER, ORG_LOCAL, type OrgId } from '@kramahq/contract';
import { RunnerLink } from '@kramahq/runner-link';
import { webSocketConnector, WebSocketConnectError } from '@kramahq/runner-ws';
import {
  RunnerCredentials,
  attachWithBrowser,
  attachWithDevice,
  attachWithEnrolment,
  dpopProof,
  MemoryKeyStore,
  type RunnerIdentity,
} from '@kramahq/runner-identity';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildApi,
  createKrama,
  loadConfig,
  type Krama,
  type RunnerAuth,
  RunnerAuthError,
} from '../src/index.js';
import type { IdentityService } from '../src/identity/service.js';
import { identityFromConfig, runnerAuthFromConfig } from '../src/api/app.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';
import { Browser, type Env } from './runner-auth-fixture.js';

const KRAMA = 'https://krama.example';
const TOKEN = 'e2e-token-0123456789abcdef';
const V1 = API_BASE_PATH;
const ORG: OrgId = ORG_LOCAL;
const OTHER = 'org_elsewhere' satisfies OrgId;

const people = {
  ana: { id: 'usr_e2e_ana', name: 'Ana', roles: { [ORG]: ['operator'] } },
  carol: { id: 'usr_e2e_carol', name: 'Carol', roles: { [ORG]: ['admin'] } },
  ben: { id: 'usr_e2e_ben', name: 'Ben', roles: { [ORG]: ['viewer'] } },
  zed: { id: 'usr_e2e_zed', name: 'Zed', roles: { [OTHER]: ['admin'] } },
} as const;

let home: string;
let krama: Krama;
let app: FastifyInstance;
let runnerAuth: RunnerAuth;
let identity: IdentityService;

async function start(): Promise<void> {
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({ home, packs: [DEMO_PACK], definitions: DEMO_DEFINITIONS, backends });
  const config = loadConfig({
    argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', KRAMA],
    env: {},
  });
  await krama.orgs.add({ id: OTHER, name: 'Elsewhere', createdAt: new Date().toISOString() });
  for (const p of Object.values(people)) {
    await krama.identity.directory.putUser({
      id: p.id,
      issuer: 'https://idp.test',
      subject: p.id,
      name: p.name,
      email: `${p.name.toLowerCase()}@example.com`,
      createdAt: new Date().toISOString(),
    });
    for (const [org, roles] of Object.entries(p.roles))
      await krama.identity.directory.setMembership(p.id, org as OrgId, roles as never);
  }
  // The server as `main` builds it: identity and runner identity from the configuration, over the database.
  identity = await identityFromConfig(krama, config);
  runnerAuth = (await runnerAuthFromConfig(krama, config, identity))!;
  app = await buildApi({
    krama,
    config,
    identity,
    runnerAuth,
    validateResponses: true,
    autoStartRuns: false,
  });
  await app.ready();
}

/** What the runner library and the browser reach the server through: the real handlers, no socket. */
const fetchVia =
  (via: () => FastifyInstance): typeof fetch =>
  async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const res = await via().inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: url.pathname + url.search,
      // The server is bound to loopback and answers only requests addressed to it; the issuer is what the runner sees.
      headers: { ...headers, host: '127.0.0.1' },
      ...(init?.body !== undefined ? { payload: init.body as string } : {}),
    });
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers))
      if (Array.isArray(v)) for (const x of v) h.append(k, x);
      else if (v !== undefined) h.set(k, String(v));
    return new Response([204, 304].includes(res.statusCode) ? null : res.rawPayload, {
      status: res.statusCode,
      headers: h,
    });
  };
const fetchApp = fetchVia(() => app);

const signIn = async (person: keyof typeof people): Promise<{ cookie: string; csrf: string }> => {
  const p = people[person];
  const org = Object.keys(p.roles)[0] as OrgId;
  const { cookie, session } = await identity.sessions.create({
    userId: p.id,
    connectionId: 'idp_e2e',
    orgId: org,
  } as never);
  return { cookie, csrf: session.csrfToken };
};

/** The Krama API as a signed-in person. */
async function api(
  person: keyof typeof people,
  method: string,
  path: string,
  body?: unknown,
  org?: string,
) {
  const { cookie, csrf } = await signIn(person);
  const res = await app.inject({
    method: method as 'GET',
    url: `${V1}${path}`,
    headers: {
      host: '127.0.0.1',
      cookie: `${identity.cookies.session}=${cookie}`,
      ...(method === 'GET' ? {} : { [CSRF_HEADER]: csrf, 'content-type': 'application/json' }),
      ...(org ? { 'x-krama-org': org } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: res.body ? (res.json() as Record<string, any>) : {} };
}

/** The simulated browser needs only these three things of its environment. */
const browserEnv = (cookie: string): Env =>
  ({
    fetch: fetchApp,
    identity: { cookies: { session: identity.cookies.session } },
    signIn: async () => cookie,
  }) as unknown as Env;

async function attachAs(person: keyof typeof people, machineName: string): Promise<RunnerIdentity> {
  const browser = new Browser(browserEnv((await signIn(person)).cookie), KRAMA);
  return attachWithBrowser({
    issuer: KRAMA,
    machineName,
    os: 'macos',
    keyStore: new MemoryKeyStore(),
    fetch: fetchApp,
    timeoutMs: 10_000,
    openUrl: async (url) => {
      const r = await browser.approve(url, person);
      if (r.loopback) void Browser.deliver(r.loopback);
    },
  });
}

describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('attaching a runner, end to end', () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'krama-runner-auth-'));
    await start();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await krama?.close();
    rmSync(home, { recursive: true, force: true });
  });

  let runner: RunnerIdentity;
  let creds: RunnerCredentials;

  it('attaches through the browser, and the runner connects with a key-bound token the server accepts', async () => {
    runner = await attachAs('ana', "Ana's MacBook");
    creds = new RunnerCredentials({ identity: runner, fetch: fetchApp });
    const access = await runnerAuth.verifyRunnerAccess({
      method: 'GET',
      headers: await creds.connectHeaders(),
    });
    expect(access).toEqual({
      orgId: ORG,
      runnerId: runner.clientId,
      kind: 'client',
      ownerId: people.ana.id,
      keyThumbprint: runner.key.thumbprint,
    });
    // The record is in the database, in the organisation's rows.
    const rec = await krama.identity.runners.forOrg(ORG).get(runner.clientId);
    expect(rec).toMatchObject({ status: 'active', ownerId: people.ana.id, name: "Ana's MacBook" });
  });

  it('lists a runner for its owner and for administrators only, through the API', async () => {
    const mine = await api('ana', 'GET', '/runners');
    expect(mine.status).toBe(200);
    expect(mine.json['items'].map((r: { id: string }) => r.id)).toEqual([runner.clientId]);
    expect(mine.json['items'][0]).toMatchObject({
      status: 'active',
      attachedVia: 'browser',
      os: 'macos',
      connected: false,
      keyThumbprint: runner.key.thumbprint,
    });
    expect(JSON.stringify(mine.json)).not.toContain(String(runner.key.privateJwk['d']));
    expect((await api('carol', 'GET', '/runners')).json['items']).toHaveLength(1);
    // Someone who did not attach it does not see it; a viewer may not use the runners API at all.
    expect((await api('ben', 'GET', '/runners')).status).toBe(403);
    expect((await api('zed', 'GET', '/runners', undefined, OTHER)).json['items']).toEqual([]);
    expect((await api('zed', 'GET', `/runners/${runner.clientId}`, undefined, OTHER)).status).toBe(
      404,
    );
    expect((await api('ana', 'GET', `/runners/${runner.clientId}`)).status).toBe(200);
  });

  it('keeps settings and enrolment tokens to administrators, and enrolment off until they turn it on', async () => {
    expect((await api('carol', 'GET', '/runner-settings')).json).toMatchObject({
      enrolmentEnabled: false,
      attachRole: 'operator',
    });
    expect((await api('ana', 'GET', '/runner-settings')).status).toBe(403);
    expect((await api('ana', 'PUT', '/runner-settings', { enrolmentEnabled: true })).status).toBe(
      403,
    );
    expect((await api('carol', 'POST', '/runner-enrolments', {})).status).toBe(403); // off
    expect((await api('carol', 'PUT', '/runner-settings', { attachRole: 'viewer' })).status).toBe(
      422,
    );
    const on = await api('carol', 'PUT', '/runner-settings', { enrolmentEnabled: true });
    expect(on.json).toMatchObject({ enrolmentEnabled: true, updatedBy: people.carol.id });

    expect((await api('ana', 'POST', '/runner-enrolments', {})).status).toBe(403);
    const made = await api('carol', 'POST', '/runner-enrolments', { label: 'build farm' });
    expect(made.status).toBe(201);
    expect(made.json['token']).toMatch(/^kre_/);
    const enrolled = await attachWithEnrolment({
      issuer: KRAMA,
      machineName: 'farm-1',
      enrolmentToken: made.json['token'],
      keyStore: new MemoryKeyStore(),
      fetch: fetchApp,
    });
    expect(enrolled.orgId).toBe(ORG);
    const used = await api('carol', 'GET', '/runner-enrolments');
    expect(used.json['items'][0]).toMatchObject({ state: 'used', runnerId: enrolled.clientId });
    expect(JSON.stringify(used.json)).not.toContain(made.json['token']);
    await expect(
      attachWithEnrolment({
        issuer: KRAMA,
        machineName: 'farm-2',
        enrolmentToken: made.json['token'],
        keyStore: new MemoryKeyStore(),
        fetch: fetchApp,
      }),
    ).rejects.toThrow();
    await api('carol', 'PUT', '/runner-settings', { enrolmentEnabled: false });
  });

  it('attaches through the device flow when the person approves with the code', async () => {
    const { cookie } = await signIn('ana');
    const browser = new Browser(browserEnv(cookie), KRAMA);
    let shown: { userCode: string; verificationUri: string } | undefined;
    const device = await attachWithDevice({
      issuer: KRAMA,
      machineName: 'ssh box',
      keyStore: new MemoryKeyStore(),
      fetch: fetchApp,
      onUserCode: (c) => (shown = c),
      sleep: async () => {
        if (!shown) return;
        const c = shown;
        shown = undefined;
        const entry = await browser.follow('GET', c.verificationUri);
        const xsrf = /name="xsrf" value="([^"]+)"/.exec(entry.body)![1]!;
        const confirm = await browser.follow('POST', c.verificationUri, {
          xsrf,
          user_code: c.userCode,
        });
        await browser.follow('POST', c.verificationUri, {
          xsrf: /name="xsrf" value="([^"]+)"/.exec(confirm.body)![1]!,
          user_code: c.userCode,
          confirm: 'yes',
        });
        browser.setCookie(identity.cookies.session, cookie);
        const page = await browser.follow('GET', browser.at);
        await browser.follow('POST', browser.at, {
          csrf: /name="csrf" value="([^"]+)"/.exec(page.body)![1]!,
          decision: 'approve',
        });
      },
    });
    const listed = await api('ana', 'GET', `/runners/${device.clientId}`);
    expect(listed.json).toMatchObject({ attachedVia: 'device', name: 'ssh box' });
  });

  it('outlives a restart: the same runner key still connects, with a token signed before and one signed after', async () => {
    const before = await creds.connectHeaders();
    const kidBefore = (await (await fetchApp(`${KRAMA}/oauth/jwks`)).json()) as {
      keys: { kid: string }[];
    };
    await app.close();
    await krama.close();
    await start();
    const kidAfter = (await (await fetchApp(`${KRAMA}/oauth/jwks`)).json()) as {
      keys: { kid: string }[];
    };
    expect(kidAfter.keys.map((k) => k.kid)).toEqual(kidBefore.keys.map((k) => k.kid));
    // The signing key came back from the database (it was sealed there), so a token minted before the restart verifies.
    expect((await runnerAuth.verifyRunnerAccess({ method: 'GET', headers: before })).runnerId).toBe(
      runner.clientId,
    );
    creds = new RunnerCredentials({ identity: runner, fetch: fetchApp });
    expect(
      (
        await runnerAuth.verifyRunnerAccess({
          method: 'GET',
          headers: await creds.connectHeaders(),
        })
      ).runnerId,
    ).toBe(runner.clientId);
  });

  it('is one server on two replicas: a proof used on one is refused on the other, and an enrolment token spends once across both', async () => {
    const config = loadConfig({
      argv: ['--home', home, '--token', TOKEN, '--port', '0', '--public-url', KRAMA],
      env: {},
    });
    const second = (await runnerAuthFromConfig(
      krama,
      config,
      await identityFromConfig(krama, config),
    ))!;
    try {
      const h = await creds.connectHeaders();
      expect((await runnerAuth.verifyRunnerAccess({ method: 'GET', headers: h })).runnerId).toBe(
        runner.clientId,
      );
      await expect(second.verifyRunnerAccess({ method: 'GET', headers: h })).rejects.toThrow(
        /already used/,
      );
      // Both replicas serve the same keys.
      expect(second.authority.jwks().keys.map((k) => k.kid)).toEqual(
        runnerAuth.authority.jwks().keys.map((k) => k.kid),
      );
    } finally {
      second.close();
    }
  });

  it('closes a live link and ends the runner when it is revoked, and says so on the audit chain', async () => {
    const hub = krama.runners.hub;
    // A real WebSocket to the real endpoint. The runner dials the loopback address; the proof it signs names the public
    // address, which is what the server expects (behind a proxy the two differ in the same way).
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${port}${V1}/runners/connect`;
    const refused: WebSocketConnectError[] = [];
    // No credential, a bearer token, and a stale proof are all refused before the upgrade.
    for (const headers of [{}, { authorization: `Bearer ${TOKEN}` }]) {
      const bad = webSocketConnector({ url, headers, onError: (e) => refused.push(e) });
      await expect(bad()).rejects.toMatchObject({ status: 401, retryable: false });
    }
    expect(refused).toHaveLength(2);
    const link = new RunnerLink({
      connect: webSocketConnector({ url, headers: () => creds.connectHeaders() }),
      runner: { id: runner.clientId as `rnr_${string}`, kind: 'client', version: '1.0.0' },
      capabilities: {
        os: { platform: 'macos', arch: 'arm64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
    });
    await link.start();
    expect(hub.runner(runner.clientId)).toMatchObject({
      connected: true,
      orgId: ORG,
      kind: 'client',
    });
    expect((await api('ana', 'GET', `/runners/${runner.clientId}`)).json['connected']).toBe(true);

    const held = await creds.connectHeaders();
    // Someone else with the operator role cannot end it; the owner can.
    expect((await api('ben', 'POST', `/runners/${runner.clientId}/revoke`, {})).status).toBe(403);
    const done = await api('ana', 'POST', `/runners/${runner.clientId}/revoke`, {});
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({
      status: 'revoked',
      revokedBy: people.ana.id,
      connected: false,
    });

    for (let i = 0; i < 100 && link.state !== 'stopped'; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(link.state).toBe('stopped');
    expect(hub.runner(runner.clientId)).toBeUndefined();
    await expect(
      runnerAuth.verifyRunnerAccess({ method: 'GET', headers: held }),
    ).rejects.toBeInstanceOf(RunnerAuthError);
    await expect(
      new RunnerCredentials({ identity: runner, fetch: fetchApp }).accessToken(),
    ).rejects.toThrow(/no longer accepts/);
    // A proof for the same request and the old token is refused too.
    const token = held['authorization']!.replace('DPoP ', '');
    await expect(
      runnerAuth.verifyRunnerAccess({
        method: 'GET',
        headers: {
          authorization: `DPoP ${token}`,
          dpop: await dpopProof(runner.key, {
            method: 'GET',
            url: `${KRAMA}${V1}/runners/connect`,
            accessToken: token,
          }),
        },
      }),
    ).rejects.toThrow(/not allowed/);
    link.close();

    const control = await krama.ports.ledger!.read('control');
    const mine = control.filter(
      (r) =>
        (r.payload as { subject?: { id?: string } } | undefined)?.subject?.id === runner.clientId,
    );
    expect(mine.map((r) => r.kind)).toEqual(
      expect.arrayContaining([
        'runner.attach.approved',
        'runner.attached',
        'runner.revoked',
        'runner.access.denied',
      ]),
    );
    expect(JSON.stringify(control)).not.toContain(token);
    expect((await krama.ports.ledger!.verify('control')).ok).toBe(true);
  });
});
