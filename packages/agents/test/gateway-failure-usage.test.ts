import type { AgentRef, GatewayEvent } from '@kramahq/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { A2AGateway } from '../src/index.js';
import { FakeA2A, status, task, type FakeOptions } from './fixtures/fake-a2a.js';

/**
 * What a new wrapper puts on the wire for a failed task (`code`, `retryable`) and for usage
 * (`urn:a2a-wrapper:usage:v1` next to the legacy `x-usage`), read through the gateway for both protocol versions.
 */
const servers: FakeA2A[] = [];
let version: '1.0' | '0.3' = '1.0';
const fake = async (o: FakeOptions = {}) => {
  const s = await new FakeA2A({ version, ...o }).start();
  servers.push(s);
  return s;
};
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const ref = (s: FakeA2A): AgentRef => ({
  id: 'agt_1',
  url: s.url,
  role: 'developer',
  backend: 'a2a-fake',
});
const run = async (frames: unknown[], backend = 'a2a-fake'): Promise<GatewayEvent[]> => {
  const s = (await fake()).queue({ frames: frames as never });
  const out: GatewayEvent[] = [];
  for await (const e of new A2AGateway().send({ ...ref(s), backend }, { text: 'go' })) out.push(e);
  return out;
};
const usages = (evs: GatewayEvent[]) =>
  evs.filter((e): e is Extract<GatewayEvent, { kind: 'usage' }> => e.kind === 'usage');
const last = (evs: GatewayEvent[]) => evs.at(-1) as Extract<GatewayEvent, { kind: 'state' }>;

const V1 = 'urn:a2a-wrapper:usage:v1';
const v1 = (o: Record<string, unknown> = {}) => ({
  scope: 'delta',
  tokens: { input: 100, output: 40, cacheRead: 7, cacheWrite: 3, reasoning: 10, total: 140 },
  costUsd: 0.25,
  byModel: { 'model-a': { input: 100, output: 40, costUsd: 0.25 } },
  ...o,
});
const legacy = { inputTokens: 100, outputTokens: 40, reasoningTokens: 10, llmCalls: 2, cost: 0.25 };
const done = (metadata: Record<string, unknown>) => status('completed', { final: true, metadata });

describe.each(['1.0', '0.3'] as const)('against an A2A %s agent', (v) => {
  beforeEach(() => {
    version = v;
  });

  describe('why a task failed', () => {
    it('carries the code and retryable of the failed status', async () => {
      const evs = await run([
        task('working'),
        status('failed', {
          final: true,
          text: 'Rate limited',
          metadata: { code: 'rate_limit', retryable: true },
        }),
      ]);
      expect(last(evs)).toMatchObject({
        state: 'failed',
        text: 'Rate limited',
        code: 'rate_limit',
        retryable: true,
      });
    });

    it('keeps retryable false when the agent says so', async () => {
      const evs = await run([
        status('failed', { final: true, metadata: { code: 'auth', retryable: false } }),
      ]);
      expect(last(evs)).toMatchObject({ code: 'auth', retryable: false });
    });

    it('leaves both absent when the agent gave neither', async () => {
      const evs = await run([task('working'), status('failed', { final: true, text: 'boom' })]);
      expect(last(evs)).toMatchObject({ state: 'failed' });
      expect(last(evs)).not.toHaveProperty('code');
      expect(last(evs)).not.toHaveProperty('retryable');
    });

    it('sets only what was given, and ignores values of the wrong type', async () => {
      const onlyCode = await run([
        status('failed', { final: true, metadata: { code: 'backend' } }),
      ]);
      expect(last(onlyCode)).toMatchObject({ code: 'backend' });
      expect(last(onlyCode)).not.toHaveProperty('retryable');
      const junk = await run([
        status('failed', { final: true, metadata: { code: 7, retryable: 'yes' } }),
      ]);
      expect(last(junk)).not.toHaveProperty('code');
      expect(last(junk)).not.toHaveProperty('retryable');
    });

    it('does not put a reason on a state that did not fail', async () => {
      const evs = await run([
        status('completed', { final: true, metadata: { code: 'backend', retryable: true } }),
      ]);
      expect(last(evs)).toMatchObject({ state: 'completed' });
      expect(last(evs)).not.toHaveProperty('code');
      expect(last(evs)).not.toHaveProperty('retryable');
    });

    it('gives a rejected task the same reason as a failed one', async () => {
      const evs = await run([
        status('rejected', { final: true, metadata: { code: 'forbidden', retryable: false } }),
      ]);
      expect(last(evs)).toMatchObject({ state: 'failed', code: 'forbidden', retryable: false });
    });

    it('reads the reason from a failed task snapshot on the stream too', async () => {
      const evs = await run([
        {
          kind: 'task',
          id: 'task_1',
          contextId: 'ctx_1',
          status: { state: 'failed' },
          artifacts: [],
          metadata: { code: 'backend', retryable: true },
        },
      ]);
      expect(last(evs)).toMatchObject({ state: 'failed', code: 'backend', retryable: true });
    });
  });

  describe('usage', () => {
    it('reads the legacy x-usage alone as before', async () => {
      const [u, ...more] = usages(await run([done({ 'x-usage': legacy })]));
      expect(more).toEqual([]);
      expect(u).toEqual({
        kind: 'usage',
        usage: [
          { unit: 'tokens', quantity: 150 },
          { unit: 'calls', quantity: 2 },
          { unit: 'credits', quantity: 0.25 },
        ],
        cost: null,
      });
    });

    it('reads the namespaced usage alone: tokens, and the USD cost the provider reported', async () => {
      const [u, ...more] = usages(await run([done({ [V1]: v1() })]));
      expect(more).toEqual([]);
      // input + output + reasoning, the same measure as the legacy summary; cache counters are not tokens spent.
      expect(u).toEqual({
        kind: 'usage',
        usage: [{ unit: 'tokens', quantity: 150 }],
        cost: { amount: 0.25, currency: 'USD' },
      });
    });

    it("books a quota backend's cost figure as credits, never as money", async () => {
      // a2a-copilot puts the premium-request count where other wrappers put dollars.
      const [u, ...more] = usages(
        await run([done({ 'x-usage': legacy, [V1]: v1({ costUsd: 1 }) })], 'a2a-copilot'),
      );
      expect(more).toEqual([]);
      expect(u!.cost).toBeNull();
      expect(u!.usage.filter((x) => x.unit === 'credits')).toEqual([
        { unit: 'credits', quantity: 1 },
      ]);
    });

    it('counts a turn once when both are on the same status, preferring the namespaced one', async () => {
      const evs = await run([
        done({ 'x-usage': { ...legacy, inputTokens: 999 }, [V1]: v1({ costUsd: 0.25 }) }),
      ]);
      const us = usages(evs);
      expect(us).toHaveLength(1);
      const tokens = us[0]!.usage.filter((x) => x.unit === 'tokens');
      expect(tokens).toEqual([{ unit: 'tokens', quantity: 150 }]); // not 150 + legacy
      // `calls` has no v1 field, so it is kept; `credits` would be the same USD again next to costUsd.
      expect(us[0]!.usage).toEqual([
        { unit: 'tokens', quantity: 150 },
        { unit: 'calls', quantity: 2 },
      ]);
      expect(us[0]!.cost).toEqual({ amount: 0.25, currency: 'USD' });
    });

    it('does not add legacy tokens again when an earlier status of the stream had the namespaced usage', async () => {
      const evs = await run([
        status('working', { metadata: { [V1]: v1({ tokens: { input: 10, output: 5 } }) } }),
        done({ 'x-usage': legacy }),
      ]);
      const total = usages(evs)
        .flatMap((u) => u.usage)
        .filter((x) => x.unit === 'tokens')
        .reduce((a, x) => a + x.quantity, 0);
      expect(total).toBe(15);
    });

    it('sums namespaced delta readings across the statuses of a turn', async () => {
      const evs = await run([
        status('working', {
          metadata: { [V1]: v1({ tokens: { input: 10, output: 5 }, costUsd: 0.1 }) },
        }),
        done({ [V1]: v1({ tokens: { input: 20, output: 5 }, costUsd: 0.2 }) }),
      ]);
      expect(usages(evs).map((u) => u.usage)).toEqual([
        [{ unit: 'tokens', quantity: 15 }],
        [{ unit: 'tokens', quantity: 25 }],
      ]);
      expect(usages(evs).map((u) => u.cost)).toEqual([
        { amount: 0.1, currency: 'USD' },
        { amount: 0.2, currency: 'USD' },
      ]);
    });

    it('keeps cost null when costUsd is null or absent, and never estimates one', async () => {
      const nul = usages(await run([done({ [V1]: v1({ costUsd: null }) })]));
      expect(nul[0]).toMatchObject({ usage: [{ unit: 'tokens', quantity: 150 }], cost: null });
      const noCost: Record<string, unknown> = v1();
      delete noCost.costUsd;
      const absent = usages(await run([done({ [V1]: noCost })]));
      expect(absent[0]).toMatchObject({ cost: null });
      expect(absent[0]!.usage.some((x) => x.unit === 'usd')).toBe(false);
    });

    it('keeps a reported zero cost as zero, not as "not reported"', async () => {
      const [u] = usages(await run([done({ [V1]: v1({ costUsd: 0 }) })]));
      expect(u!.cost).toEqual({ amount: 0, currency: 'USD' });
    });

    it('keeps the legacy billing weight when the namespaced reading reports no USD cost', async () => {
      const [u] = usages(await run([done({ 'x-usage': legacy, [V1]: v1({ costUsd: null }) })]));
      expect(u).toEqual({
        kind: 'usage',
        usage: [
          { unit: 'tokens', quantity: 150 },
          { unit: 'calls', quantity: 2 },
          { unit: 'credits', quantity: 0.25 },
        ],
        cost: null,
      });
    });

    it('does not count a cumulative reading, which is a running total, and uses the legacy summary instead', async () => {
      const evs = await run([
        done({ [V1]: v1({ scope: 'cumulative', series: 's1' }), 'x-usage': legacy }),
      ]);
      const us = usages(evs);
      expect(us).toHaveLength(1);
      expect(us[0]!.usage).toContainEqual({ unit: 'tokens', quantity: 150 });
      expect(us[0]!.cost).toBeNull();
      // With nothing else to read, a cumulative reading reports nothing rather than a total counted twice.
      expect(usages(await run([done({ [V1]: v1({ scope: 'cumulative' }) })]))).toEqual([]);
      expect(usages(await run([done({ [V1]: v1({ scope: 'weird' }) })]))).toEqual([]);
    });

    it('falls back to total when the parts are missing, and ignores a malformed reading', async () => {
      const [u] = usages(await run([done({ [V1]: v1({ tokens: { total: 90 } }) })]));
      expect(u!.usage).toEqual([{ unit: 'tokens', quantity: 90 }]);
      expect(usages(await run([done({ [V1]: 'nope' })]))).toEqual([]);
      expect(usages(await run([done({ [V1]: { scope: 'delta' } })]))).toEqual([]);
    });

    it('reports usage that arrives with a failed status, next to its reason', async () => {
      const evs = await run([
        status('failed', {
          final: true,
          metadata: { code: 'backend', retryable: true, [V1]: v1() },
        }),
      ]);
      expect(usages(evs)).toHaveLength(1);
      expect(last(evs)).toMatchObject({ state: 'failed', code: 'backend', retryable: true });
    });
  });
});
