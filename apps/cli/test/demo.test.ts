import type { DemoOptions, DemoResult } from '@kramahq/server';
import { describe, expect, it } from 'vitest';
import { cli } from './helpers.js';

const fakeDemo = (status: DemoResult['status'] = 'completed') => {
  const seen: DemoOptions[] = [];
  return {
    seen,
    demo: (async (o: DemoOptions) => {
      seen.push(o);
      o.out?.('run completed');
      return {
        runId: 'run_1',
        status,
        timeline: [],
        orchestratorUsage: [],
        workerUsage: [],
        phases: [],
      };
    }) as never,
  };
};

describe('krama demo', () => {
  it('runs the built-in demo, approving its question when the input is not a terminal', async () => {
    const d = fakeDemo();
    const r = await cli(['demo'], { demo: d.demo });
    expect(r.code).toBe(0);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ mode: 'native', approve: 'auto' });
    expect(d.seen[0]!.home).toBeUndefined();
    expect(r.out).toContain('run completed\n');
  });

  it('asks on a terminal unless --yes, and passes --mode and --home', async () => {
    const d = fakeDemo();
    await cli(['demo', '--mode', 'krama', '--home', '/h'], { demo: d.demo, isTTY: true });
    await cli(['demo', '--yes'], { demo: d.demo, isTTY: true });
    expect(d.seen[0]).toMatchObject({ mode: 'krama', approve: 'prompt', home: '/h' });
    expect(d.seen[1]).toMatchObject({ approve: 'auto' });
  });

  it('exits 1 when the run does not complete', async () => {
    expect((await cli(['demo'], { demo: fakeDemo('failed').demo })).code).toBe(1);
  });

  it('refuses an unknown mode or flag with the usage, and runs nothing', async () => {
    const d = fakeDemo();
    const bad = await cli(['demo', '--mode', 'other'], { demo: d.demo });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('krama demo [--mode native|krama]');
    expect((await cli(['demo', '--nope'], { demo: d.demo })).code).toBe(2);
    expect(d.seen).toHaveLength(0);
  });

  it('is listed in krama --help, and has its own --help', async () => {
    expect((await cli(['--help'])).out).toMatch(/\n {2}demo {10}/);
    const h = await cli(['demo', '--help'], { demo: fakeDemo().demo });
    expect(h.code).toBe(0);
    expect(h.out).toContain('nothing spent');
  });
});
