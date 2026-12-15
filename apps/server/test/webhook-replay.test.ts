import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { API_BASE_PATH, type Run, type Schedule } from '@kramahq/contract';
import type { Clock } from '@kramahq/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  WEBHOOK_SEEN_KIND,
  WEBHOOK_SEEN_MS,
  WEBHOOK_TOLERANCE_MS,
  buildApi,
  createKrama,
  loadConfig,
  type Krama,
} from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const TOKEN = 'test-token-0123456789abcdef';
const V1 = API_BASE_PATH;
const SECRET = 'whsec-replay-0123456789abcdef';
const SECRET_ENV = 'KRAMA_SECRET_REPLAY_HOOK';

class ManualClock implements Clock {
  private t = Date.parse('2030-01-01T00:00:00.000Z');
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

let home: string;
let krama: Krama;
let app: FastifyInstance;
const clock = new ManualClock();
const started: string[] = [];

beforeAll(async () => {
  process.env[SECRET_ENV] = SECRET;
  home = mkdtempSync(join(tmpdir(), 'krama-webhook-'));
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    clock,
    tickMs: 3_600_000,
  });
  // A started run would start an agent process; here it is only noted.
  vi.spyOn(krama.runner, 'start').mockImplementation(async (id) => void started.push(id));
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  app = await buildApi({ krama, config, validateResponses: true, autoStartRuns: false });
  await app.ready();
}, 60_000);

afterAll(async () => {
  delete process.env[SECRET_ENV];
  await app?.close();
  await krama?.close();
  rmSync(home, { recursive: true, force: true });
});

const hook = async (over: Record<string, unknown> = {}): Promise<Schedule> => {
  const res = await app.inject({
    method: 'POST',
    url: `${V1}/schedules`,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: {
      name: 'On push',
      pack: { id: DEMO_PACK.id, pin: 'latest' },
      trigger: { type: 'webhook', url: 'ignored', secretRef: 'replay-hook' },
      input: { text: 'build it' },
      // Several runs may be open at once, so what is tested is the delivery, not the overlap rule.
      policies: { overlap: 'allow', missedFire: 'catch_up', maxConcurrent: 5 },
      budget: { perRun: { amount: 5, currency: 'USD' } },
      ...over,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as Schedule;
};
const runsOf = async (id: string): Promise<Run[]> =>
  (
    (
      await app.inject({
        method: 'GET',
        url: `${V1}/schedules/${id}/runs`,
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).json() as { items: Run[] }
  ).items;
const post = (token: string, body: string, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `${V1}/triggers/webhooks/${token}`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: body,
  });
const unix = (offsetMs = 0) => String(Math.floor((clock.now().getTime() + offsetMs) / 1000));
/** Krama's scheme: the signature covers `<timestamp>.<body>`. */
const signed = (body: string, o: { ts?: string; secret?: string; delivery?: string } = {}) => {
  const ts = o.ts ?? unix();
  return {
    'x-krama-timestamp': ts,
    'x-krama-signature': `sha256=${createHmac('sha256', o.secret ?? SECRET)
      .update(`${ts}.${body}`)
      .digest('hex')}`,
    ...(o.delivery ? { 'x-krama-delivery': o.delivery } : {}),
  };
};
/** What GitHub sends: the body alone is signed, and there is no timestamp. */
const github = (body: string, delivery?: string) => ({
  'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
  ...(delivery ? { 'x-github-delivery': delivery } : {}),
});
const seenRecords = async (id: string) =>
  (
    await krama.ports.store.jobs!.list({
      owner: `webhook:${id}`,
      kind: WEBHOOK_SEEN_KIND,
      status: ['pending'],
    })
  ).items;

describe('Krama signature with a timestamp', () => {
  it('starts a run for a good signature and a fresh timestamp, and says what happened', async () => {
    const s = await hook();
    const body = '{"ref":"main"}';
    const res = await post(s.id, body, signed(body));
    expect(res.statusCode).toBe(202);
    const out = res.json() as { outcome: string; runId: string };
    expect(out.outcome).toBe('started');
    expect((await runsOf(s.id)).map((r) => r.id)).toEqual([out.runId]);
    expect(started).toContain(out.runId);
  });

  it('accepts a timestamp up to 5 minutes either side and refuses a stale or a future one with the same 401 problem', async () => {
    const s = await hook();
    const body = '{"n":1}';
    const edge = WEBHOOK_TOLERANCE_MS - 1000;
    expect(
      (await post(s.id, body, signed(body, { ts: unix(-edge), delivery: 'e1' }))).statusCode,
    ).toBe(202);
    expect(
      (await post(s.id, body, signed(body, { ts: unix(edge), delivery: 'e2' }))).statusCode,
    ).toBe(202);
    const before = (await runsOf(s.id)).length;
    for (const [ts, delivery] of [
      [unix(-WEBHOOK_TOLERANCE_MS - 2000), 'stale'],
      [unix(WEBHOOK_TOLERANCE_MS + 2000), 'future'],
    ] as const) {
      const res = await post(s.id, body, signed(body, { ts, delivery }));
      expect(res.statusCode).toBe(401);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.json<{ detail: string }>().detail).toContain('within 5 minutes');
    }
    // Not a unix number at all.
    expect((await post(s.id, body, signed(body, { ts: 'yesterday' }))).statusCode).toBe(401);
    expect(await runsOf(s.id)).toHaveLength(before);
  });

  it('refuses a timestamp that was changed after signing', async () => {
    const s = await hook();
    const body = '{}';
    const good = signed(body);
    const res = await post(s.id, body, { ...good, 'x-krama-timestamp': unix(1000) });
    expect(res.statusCode).toBe(401);
    expect(await runsOf(s.id)).toHaveLength(0);
  });

  it('gives a wrong signature the same 401, word for word, as an unknown schedule', async () => {
    const s = await hook();
    const body = '{"a":1}';
    const wrong = await post(s.id, body, signed(body, { secret: 'not-the-secret-0123456789' }));
    const unknown = await post('sch_doesnotexist', body, signed(body));
    const noTimestamp = await post(s.id, body, {
      'x-krama-signature': signed(body)['x-krama-signature'],
    });
    for (const r of [wrong, unknown, noTimestamp]) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(wrong.json());
    }
    expect(await runsOf(s.id)).toHaveLength(0);
  });
});

describe('a delivery is accepted once', () => {
  it('answers a replay of the same delivery id with 200 duplicate and starts nothing', async () => {
    const s = await hook();
    const body = '{"commit":"abc"}';
    const first = await post(s.id, body, signed(body, { delivery: 'del-1' }));
    expect(first.statusCode).toBe(202);
    const count = started.length;
    clock.advance(1000);
    // The same delivery id, even re-signed with a newer timestamp, is the same delivery.
    const again = await post(s.id, body, signed(body, { delivery: 'del-1' }));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    expect(started).toHaveLength(count);
    expect(await runsOf(s.id)).toHaveLength(1);
  });

  it('keeps one delivery id apart between schedules', async () => {
    const a = await hook({ name: 'A' });
    const b = await hook({ name: 'B' });
    expect((await post(a.id, '{}', signed('{}', { delivery: 'shared' }))).statusCode).toBe(202);
    expect((await post(b.id, '{}', signed('{}', { delivery: 'shared' }))).statusCode).toBe(202);
  });

  it('starts two runs for the same body sent twice with different delivery ids, even in the same millisecond', async () => {
    const s = await hook();
    const body = '{"same":"body"}';
    const one = await post(s.id, body, signed(body, { delivery: 'a' }));
    const two = await post(s.id, body, signed(body, { delivery: 'b' }));
    expect([one.statusCode, two.statusCode]).toEqual([202, 202]);
    const ids = [one, two].map((r) => (r.json() as { runId: string }).runId);
    expect(new Set(ids).size).toBe(2);
    expect(await runsOf(s.id)).toHaveLength(2);
  });

  it('without a delivery header, takes the timestamp and body as the identity: the same call twice is one run', async () => {
    const s = await hook();
    const body = '{"x":1}';
    const headers = signed(body);
    expect((await post(s.id, body, headers)).statusCode).toBe(202);
    const again = await post(s.id, body, headers);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    // Another second, same body: a new delivery.
    clock.advance(2000);
    expect((await post(s.id, body, signed(body))).statusCode).toBe(202);
    expect(await runsOf(s.id)).toHaveLength(2);
  });

  it('reads x-github-delivery on Krama-signed calls too, and prefers x-krama-delivery', async () => {
    const s = await hook();
    const body = '{}';
    const h = signed(body);
    expect((await post(s.id, body, { ...h, 'x-github-delivery': 'g1' })).statusCode).toBe(202);
    expect((await post(s.id, body, { ...h, 'x-github-delivery': 'g1' })).statusCode).toBe(200);
    // x-krama-delivery wins over the GitHub one, so this is a new delivery.
    expect(
      (await post(s.id, body, { ...h, 'x-github-delivery': 'g1', 'x-krama-delivery': 'k1' }))
        .statusCode,
    ).toBe(202);
  });

  it('refuses a delivery id that is empty, too long, or has spaces', async () => {
    const s = await hook();
    for (const delivery of ['x'.repeat(129), 'has space', '']) {
      const res = await post(s.id, '{}', {
        ...signed('{}'),
        'x-krama-delivery': delivery,
      });
      // An empty header counts as not sent, so the hash is used and the call is fine.
      expect(res.statusCode, delivery).toBe(delivery === '' ? 202 : 400);
    }
  });

  it('does not use a delivery up when nothing started: a skipped or ignored call may be retried', async () => {
    const s = await hook({
      policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
    });
    const first = await post(s.id, '{}', signed('{}', { delivery: 'one' }));
    expect(first.statusCode).toBe(202);
    const skipped = await post(s.id, '{}', signed('{}', { delivery: 'two' }));
    expect(skipped.json()).toEqual({ outcome: 'skipped', reason: 'overlap' });
    expect(await seenRecords(s.id)).toHaveLength(1);
    await krama.engine.runs.stop((first.json() as { runId: string }).runId, {
      type: 'system',
      id: 'engine',
    });
    const retry = await post(s.id, '{}', signed('{}', { delivery: 'two' }));
    expect((retry.json() as { outcome: string }).outcome).toBe('started');
  });
});

describe('GitHub-style signatures', () => {
  it('are accepted with a delivery id, and a repeat of that delivery is a duplicate', async () => {
    const s = await hook();
    const body = '{"zen":"keep it logically awesome"}';
    const first = await post(s.id, body, github(body, 'gh-guid-1'));
    expect(first.statusCode).toBe(202);
    expect((first.json() as { outcome: string }).outcome).toBe('started');
    const again = await post(s.id, body, github(body, 'gh-guid-1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    // A redelivery under another id (a new push) is a new run.
    expect((await post(s.id, body, github(body, 'gh-guid-2'))).statusCode).toBe(202);
    expect(await runsOf(s.id)).toHaveLength(2);
  });

  it('are refused with 400 and a clear message when no delivery id is named', async () => {
    const s = await hook();
    const body = '{}';
    const res = await post(s.id, body, github(body));
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const p = res.json<{ code: string; detail: string }>();
    expect(p.code).toBe('bad_request');
    expect(p.detail).toContain('x-github-delivery');
    expect(p.detail).toContain('replay');
    expect(await runsOf(s.id)).toHaveLength(0);
  });

  it('still get the 401, not the 400, when the signature is wrong (the 400 is only for callers who hold the secret)', async () => {
    const s = await hook();
    const res = await post(s.id, '{}', {
      'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
    });
    expect(res.statusCode).toBe(401);
    expect((await post('sch_nope', '{}', github('{}'))).statusCode).toBe(401);
  });
});

describe('the record of what was seen', () => {
  it('is a webhook.seen job due in 24 hours, and is gone when it falls due', async () => {
    const s = await hook();
    const at = clock.now().getTime();
    expect((await post(s.id, '{}', signed('{}', { delivery: 'forget-me' }))).statusCode).toBe(202);
    const [record, ...rest] = await seenRecords(s.id);
    expect(rest).toEqual([]);
    expect(record!.dedupeKey).toBe(`webhook:${s.id}:forget-me`);
    expect(Date.parse(record!.dueAt)).toBe(at + WEBHOOK_SEEN_MS);
    // The secret is not in it, nor is anything of the body.
    expect(JSON.stringify(record)).not.toContain(SECRET);

    clock.advance(WEBHOOK_SEEN_MS - 60_000);
    await krama.ticker!.tick();
    expect((await post(s.id, '{}', signed('{}', { delivery: 'forget-me' }))).statusCode).toBe(200);

    clock.advance(120_000);
    expect(await krama.ticker!.tick()).toBeGreaterThan(0);
    expect(await seenRecords(s.id)).toEqual([]);
    // Forgotten: the same delivery id is accepted again.
    const late = await post(s.id, '{}', signed('{}', { delivery: 'forget-me' }));
    expect(late.statusCode).toBe(202);
    expect((late.json() as { outcome: string }).outcome).toBe('started');
  });
});
