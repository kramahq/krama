import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry, ProcessAgentRuntime } from '@kramahq/agent-runtime';
import { API_BASE_PATH, ORG_LOCAL, type OrgId, type Run } from '@kramahq/contract';
import { A2AGateway } from '@kramahq/gateway';
import { firstMessage } from '@kramahq/orchestrator-mcp';
import { RemoteAgentRuntime } from '@kramahq/runner-hub';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

/**
 * A run of another organisation is driven like a built-in one: its orchestrator, its tool calls, its events and its
 * recovery happen in its own organisation. Agents are stand-ins (no process starts and no model is called), so these are
 * quick; the same run on real scripted agent processes is in `demo.test.ts` (`KRAMA_SLOW_TESTS=1`).
 */
const ORG_B = 'org_b' as OrgId;
const TOKEN = 'test-token-0123456789abcdef';
const SECRET = 'whsec-per-org-0123456789abcdef';
const SECRET_ENV = 'KRAMA_SECRET_PER_ORG_HOOK';
const user = { type: 'user' as const, id: 'u_b', name: 'B user' };

const homes: string[] = [];
const open: Krama[] = [];
const apps: FastifyInstance[] = [];
let home: string;
let errors: [unknown, string][];
/** What each stand-in orchestrator was sent, in order. */
let sent: { runId: string | undefined; role: string; text: string }[];
/** The MCP token each started agent was given. */
const tokenOf = new Map<string, string>();
/** The orchestrator's scripted work, one entry per turn it is sent, by run. */
let turns: ((c: Client, k: Krama) => Promise<void>)[];
let current: Krama | undefined;
let holdOpen = false;

const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args });
  const body = JSON.parse((r.content as { text: string }[])[0]?.text ?? '{}');
  expect(r.isError, JSON.stringify(body)).toBeFalsy();
  return body as Record<string, unknown>;
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'krama-runs-per-org-'));
  homes.push(home);
  errors = [];
  sent = [];
  turns = [];
  holdOpen = false;
  tokenOf.clear();
  process.env[SECRET_ENV] = SECRET;
  let n = 0;
  const spawned = new Map<string, { id: string; url: string; role: string; backend: string }>();
  vi.spyOn(ProcessAgentRuntime.prototype, 'spawn').mockImplementation(async (spec) => {
    const id = spec.instanceId ?? `agt_fake${++n}`;
    const agent = {
      id,
      url: `http://127.0.0.1:1/${id}`,
      role: spec.definition.role,
      backend: 'a2a-demo',
    };
    spawned.set(id, agent);
    return { ...agent, status: 'idle', startedAt: new Date().toISOString() } as never;
  });
  // The orchestrator's token is in the spec the server hands the runtime; it does not reach the runner's process as written.
  const spawnOnRunner = RemoteAgentRuntime.prototype.spawn;
  vi.spyOn(RemoteAgentRuntime.prototype, 'spawn').mockImplementation(async function (
    this: RemoteAgentRuntime,
    spec,
  ) {
    const agent = await spawnOnRunner.call(this, spec);
    const t = spec.env?.['KRAMA_MCP_TOKEN'];
    if (t) tokenOf.set(agent.id, t);
    return agent;
  });
  vi.spyOn(ProcessAgentRuntime.prototype, 'ref').mockImplementation((id) => spawned.get(id));
  vi.spyOn(ProcessAgentRuntime.prototype, 'stop').mockImplementation(
    async () => undefined as never,
  );
  vi.spyOn(A2AGateway.prototype, 'send').mockImplementation(async function* (agent, message) {
    sent.push({ runId: message.correlation?.runId, role: agent.role, text: message.text });
    const task = `t${sent.length}`;
    yield { kind: 'state', state: 'working', taskId: task, contextId: `ctx_${agent.id}` } as never;
    if (agent.role === 'orchestrator') {
      if (holdOpen) {
        await new Promise<void>((resolve) => {
          if (message.signal?.aborted) return resolve();
          message.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      const script = turns.shift();
      if (script) {
        const client = new Client({ name: 'scripted-orchestrator', version: '0.0.0' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${current!.mcp.baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${tokenOf.get(agent.id)}` } },
          }),
        );
        try {
          await script(client, current!);
        } finally {
          await client.close().catch(() => undefined);
        }
      }
    } else {
      // A worker answers with a document and says what it cost.
      yield {
        kind: 'artifact',
        name: 'response',
        mediaType: 'text/plain',
        bytes: new TextEncoder().encode(`${agent.role} wrote this`),
      } as never;
      yield {
        kind: 'usage',
        usage: [{ unit: 'tokens', quantity: 100 }],
        cost: { amount: 0.01, currency: 'USD' },
      } as never;
    }
    yield { kind: 'state', state: 'completed', taskId: task } as never;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env[SECRET_ENV];
  for (const a of apps.splice(0)) await a.close().catch(() => undefined);
  for (const k of open.splice(0)) await k.close().catch(() => undefined);
});
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

async function boot(recovery?: 'auto' | 'manual'): Promise<Krama> {
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  const k = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    tickMs: 3_600_000,
    policy: {
      defaultDelegation: 'krama',
      defaultOrchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-demo' },
    },
    inProcessOrgs: [ORG_B],
    ...(recovery ? { recovery } : {}),
    onError: (e, where) => void errors.push([e, where]),
  });
  await k.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-16T00:00:00.000Z' });
  open.push(k);
  current = k;
  return k;
}
const until = async (cond: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for ${what} (${errors.map(([e, w]) => `${w}: ${(e as Error).message}`).join('; ')})`,
  );
};
const statusIn = async (k: Krama, orgId: OrgId, id: string) =>
  (await k.forOrg(orgId).ports.store.runs.get(id))?.value.run.status;
const newRun = async (k: Krama, orgId: OrgId) =>
  (
    await k
      .forOrg(orgId)
      .runs.create({ packId: DEMO_PACK.id, input: { text: 'notes' }, budget: { max: 5 } }, user)
  ).id;

describe('a run of another organisation', () => {
  it('runs the demo pack to completion, and its events, transcript, artifacts and usage land in that organisation only', async () => {
    const k = await boot();
    const b = k.forOrg(ORG_B);
    const id = await newRun(k, ORG_B);
    turns.push(async (c) => {
      await call(c, 'delegate_to_agent', {
        phaseId: 'draft',
        role: 'author',
        task: 'Write the notes',
      });
      await call(c, 'record_phase_outcome', {
        phaseId: 'draft',
        status: 'success',
        reason: 'ok',
        gating: 'continue',
      });
      await call(c, 'delegate_to_agent', {
        phaseId: 'review',
        role: 'reviewer',
        task: 'Review the notes',
      });
      await call(c, 'record_phase_outcome', {
        phaseId: 'review',
        status: 'success',
        reason: 'ok',
        gating: 'continue',
      });
    });
    await k.startRun((await b.ports.store.runs.get(id))!.value.run, ORG_B);
    // The publish gate is a decision of that organisation; its person approves.
    await until(
      async () => (await statusIn(k, ORG_B, id)) === 'awaiting_decision',
      'the publish approval',
    );
    const decision = (await b.ports.store.decisions.list({ runId: id, status: ['pending'] }))
      .items[0]!.value.decision;
    await b.decisions.resolve(decision.id, { optionId: 'approve' }, user);
    await until(async () => (await statusIn(k, ORG_B, id)) === 'completed', 'the run to complete');
    await k.runner.idle(id);
    expect(errors).toEqual([]);

    // Where it is: in B, and nowhere in the built-in organisation.
    expect(await statusIn(k, ORG_LOCAL, id)).toBeUndefined();
    const local = k.forOrg(ORG_LOCAL);

    // Events: the run's, its steps' and its usage are in B's log.
    const events = await b.ports.events.read({ topics: [`run:${id}`], limit: 1000 });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['run.completed', 'step.completed', 'cost.updated']),
    );
    expect(await local.ports.events.read({ topics: [`run:${id}`], limit: 1000 })).toEqual([]);

    // Transcript: the orchestrator's tool calls are on B's chain for the run, and on none of the built-in organisation's.
    const chain = await b.ports.ledger!.read(`run:${id}`, { limit: 5000 });
    expect(chain.map((r) => r.kind)).toEqual(
      expect.arrayContaining(['tool.call', 'tool.result', 'decision.resolved']),
    );
    expect(await local.ports.ledger!.read(`run:${id}`, { limit: 5000 })).toEqual([]);

    // Artifacts: what the workers wrote.
    expect((await b.ports.artifacts.listByRun(id)).length).toBeGreaterThanOrEqual(2);
    expect(await local.ports.artifacts.listByRun(id)).toEqual([]);

    // Usage: counted in B's run (and its spend), never in another organisation's.
    const spent = events.filter((e) => e.type === 'cost.updated');
    expect(spent.length).toBeGreaterThan(0);
    expect((await b.ports.store.runs.get(id))!.value.run.budget.spent?.amount).toBeGreaterThan(0);

    // The agents it started belong to B, and are listed for B alone.
    const mine = k.runtime.list({ orgId: ORG_B });
    expect(mine.length).toBeGreaterThan(0);
    for (const a of mine) expect(k.runtime.orgOf(a.id)).toBe(ORG_B);
    expect(k.runtime.list({ orgId: ORG_LOCAL })).toEqual([]);
    for (const a of mine) expect(k.runners.hub.binding(a.id)?.orgId).toBe(ORG_B);
  }, 60_000);

  it('answers the agent routes for its own organisation only', async () => {
    const k = await boot();
    const id = await newRun(k, ORG_B);
    holdOpen = true;
    await k.startRun((await k.forOrg(ORG_B).ports.store.runs.get(id))!.value.run, ORG_B);
    await until(() => sent.some((s) => s.runId === id), 'the orchestrator to be sent the start');
    const agent = k.runtime.list({ orgId: ORG_B })[0]!;
    const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
    const get = async (orgId: OrgId) => {
      const app = await buildApi({
        krama: k,
        config,
        validateResponses: true,
        autoStartRuns: false,
        principal: {
          id: 'u',
          name: 'U',
          memberships: [{ orgId, roles: ['admin'] }],
          permissions: ['*'],
        },
      });
      apps.push(app);
      await app.ready();
      return app.inject({
        method: 'GET',
        url: `${API_BASE_PATH}/agents/${agent.id}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
    };
    expect((await get(ORG_B)).statusCode).toBe(200);
    expect((await get(ORG_LOCAL)).statusCode).toBe(404);
  }, 60_000);
});

describe('recovery covers every organisation', () => {
  it('restarts the orchestrator of an interrupted run in its own organisation (auto)', async () => {
    const k1 = await boot();
    const id = await newRun(k1, ORG_B);
    holdOpen = true;
    await k1.forOrg(ORG_B).runs.plan(id);
    await k1.close();
    open.splice(open.indexOf(k1), 1);

    const k2 = await boot();
    await until(
      () => sent.filter((s) => s.runId === id).length >= 1,
      'the orchestrator to be sent the brief',
    );
    expect(sent.find((s) => s.runId === id)!.text).toBe(firstMessage('resume'));
    expect(await statusIn(k2, ORG_B, id)).toBe('running');
    const events = await k2.forOrg(ORG_B).ports.events.read({ topics: [`run:${id}`], limit: 100 });
    expect(
      events
        .filter((e) => e.type === 'run.updated')
        .map((e) => (e.data as { status: string }).status),
    ).toContain('interrupted');
    expect(errors).toEqual([]);
  }, 60_000);

  it('leaves it interrupted in manual mode, and the organisation resumes it', async () => {
    const k1 = await boot();
    const id = await newRun(k1, ORG_B);
    holdOpen = true;
    await k1.forOrg(ORG_B).runs.plan(id);
    await k1.close();
    open.splice(open.indexOf(k1), 1);

    const k2 = await boot('manual');
    await new Promise((r) => setTimeout(r, 150));
    expect(await statusIn(k2, ORG_B, id)).toBe('interrupted');
    expect(sent.filter((s) => s.runId === id)).toEqual([]);
    await k2.runner.resume(id, undefined, ORG_B);
    await until(() => sent.some((s) => s.runId === id), 'the orchestrator to be sent the brief');
    expect(await statusIn(k2, ORG_B, id)).toBe('running');
  }, 60_000);
});

describe('a webhook of another organisation', () => {
  it("fires in the schedule's organisation", async () => {
    const k = await boot();
    const started: [string, string][] = [];
    vi.spyOn(k.runner, 'start').mockImplementation(
      async (rid, orgId) => void started.push([rid, orgId ?? ORG_LOCAL]),
    );
    const b = k.forOrg(ORG_B);
    const schedule = await b.schedules.create(
      {
        name: 'On push',
        pack: { id: DEMO_PACK.id, pin: 'latest' },
        trigger: { type: 'webhook', url: 'ignored', secretRef: 'per-org-hook' },
        input: { text: 'build it' },
        policies: { overlap: 'allow', missedFire: 'catch_up', maxConcurrent: 5 },
        budget: { perRun: { amount: 5, currency: 'USD' } },
      } as never,
      { type: 'user', id: 'u_b', name: 'B user' },
    );
    const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
    const app = await buildApi({ krama: k, config, validateResponses: true, autoStartRuns: false });
    apps.push(app);
    await app.ready();
    const body = '{"ref":"main"}';
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await app.inject({
      method: 'POST',
      url: `${API_BASE_PATH}/triggers/webhooks/${schedule.value.id}`,
      headers: {
        'content-type': 'application/json',
        'x-krama-timestamp': ts,
        'x-krama-signature': `sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`,
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(202);
    const out = res.json() as { outcome: string; runId: string };
    expect(out.outcome).toBe('started');
    // The run is B's, and its orchestrator was started for B.
    expect(await statusIn(k, ORG_B, out.runId)).toBeDefined();
    expect(await statusIn(k, ORG_LOCAL, out.runId)).toBeUndefined();
    await until(() => started.length > 0, 'the run to be started');
    expect(started).toEqual([[out.runId, ORG_B]]);
  }, 60_000);
});

export type { Run };
