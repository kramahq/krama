import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { launch } from '../src/update/launch.js';
import { EXIT_UPDATED } from '../src/update/updater.js';
import { VersionStore } from '../src/update/versions.js';
import { EXIT_ATTACH_AGAIN } from '../src/exit.js';

/** A runner process that does what the test says, in virtual time. */
class FakeChild {
  pid = 4000;
  private exitListeners: ((code: number | null) => void)[] = [];
  killed = false;
  constructor(readonly version: string) {}
  kill() {
    this.killed = true;
    this.end(null);
  }
  once(event: string, fn: (...a: never[]) => void) {
    if (event === 'exit') this.exitListeners.push(fn as never);
  }
  end(code: number | null) {
    for (const l of this.exitListeners.splice(0)) l(code);
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'krama-versions-'));
  const store = new VersionStore(root, 'linux');
  const install = (v: string) => {
    mkdirSync(join(root, v), { recursive: true });
    writeFileSync(store.programOf(v), 'x');
  };
  return { root, store, install };
}

/**
 * Runs the loop with scripted children. `plan[version]` is called when that version starts and says how it behaves:
 * `healthyAfter` virtual ms (it then keeps running until it is told to exit), or exit with a code after `exitAfter` ms.
 */
function harness(
  store: VersionStore,
  plan: Record<
    string,
    (n: number) => { healthyAfter?: number; exitAfter?: number; code?: number } | undefined
  >,
) {
  let clock = 0;
  const started: string[] = [];
  const log: string[] = [];
  const counts = new Map<string, number>();
  const children: FakeChild[] = [];
  const ac = new AbortController();
  const behaviour = new Map<
    FakeChild,
    { healthyAfter?: number; exitAfter?: number; code?: number; at: number }
  >();
  const run = () =>
    launch({
      store,
      start: (_p, version) => {
        const c = new FakeChild(version);
        children.push(c);
        started.push(version);
        const n = (counts.get(version) ?? 0) + 1;
        counts.set(version, n);
        const b = plan[version]?.(n);
        const entry = { ...(b ?? {}), at: clock };
        behaviour.set(c, entry);
        // A child that is to stop on its own does so when nothing else is going on (virtual time jumps to its moment).
        if (entry.exitAfter !== undefined)
          setTimeout(() => {
            if (!behaviour.has(c)) return;
            behaviour.delete(c);
            clock = Math.max(clock, entry.at + entry.exitAfter!);
            c.end(entry.code ?? 1);
          }, 2);
        return c as never;
      },
      healthy: async () => {
        const c = children.at(-1)!;
        const b = behaviour.get(c)!;
        return b.healthyAfter !== undefined && clock - b.at >= b.healthyAfter;
      },
      signal: ac.signal,
      // Virtual time: a sleep moves the clock, and lets a scripted exit happen when its time has come.
      sleep: async (ms) => {
        clock += ms;
        for (const [c, b] of behaviour)
          if (b.exitAfter !== undefined && clock - b.at >= b.exitAfter) {
            behaviour.delete(c);
            c.end(b.code ?? 1);
          }
      },
      now: () => clock,
      log: (l) => log.push(l),
      healthWindowMs: 10_000,
      pollMs: 1000,
      initialDelayMs: 1000,
    });
  return { run, started, log, ac, children, clock: () => clock };
}

describe('the launcher loop', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(async () => {
    s = setup();
    s.install('1.0.0');
    await s.store.setCurrent('1.0.0');
  });

  it('starts the current version and ends with its exit code when it stops on purpose', async () => {
    const h = harness(s.store, { '1.0.0': () => ({ exitAfter: 5000, code: 0 }) });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0']);
  });

  it('does not restart a machine that must be attached again', async () => {
    const h = harness(s.store, { '1.0.0': () => ({ exitAfter: 1000, code: EXIT_ATTACH_AGAIN }) });
    expect(await h.run()).toBe(EXIT_ATTACH_AGAIN);
    expect(h.started).toEqual(['1.0.0']);
  });

  it('starts a crashed runner again, after a growing wait', async () => {
    const h = harness(s.store, {
      '1.0.0': (n) => (n < 3 ? { exitAfter: 100, code: 1 } : { exitAfter: 100, code: 0 }),
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.0.0', '1.0.0']);
    expect(h.log.filter((l) => /stopped unexpectedly/.test(l))).toHaveLength(2);
  });

  it('switches to the version the runner unpacked when it exits "updated", and keeps the one before', async () => {
    s.install('1.1.0');
    await s.store.setPending({ to: '1.1.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': () => ({ exitAfter: 100, code: EXIT_UPDATED }),
      '1.1.0': () => ({ healthyAfter: 2000, exitAfter: 6000, code: 0 }),
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.1.0']);
    expect(await s.store.current()).toBe('1.1.0');
    expect(await s.store.previous()).toBe('1.0.0');
    // Healthy: the probation ended, and the new one stays.
    expect(await s.store.probation()).toBeUndefined();
    expect(await s.store.rollbackReport()).toBeUndefined();
    expect(await s.store.pending()).toBeUndefined();
  });

  it('goes back to the previous version when the new one is not healthy within the window, and says so', async () => {
    s.install('1.1.0');
    await s.store.setPending({ to: '1.1.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': (n) =>
        n === 1 ? { exitAfter: 100, code: EXIT_UPDATED } : { exitAfter: 100, code: 0 },
      // It runs, but never connects.
      '1.1.0': () => ({}),
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.1.0', '1.0.0']);
    expect(h.children[1]!.killed).toBe(true);
    expect(await s.store.current()).toBe('1.0.0');
    expect(await s.store.bad()).toEqual(['1.1.0']);
    expect(await s.store.rollbackReport()).toMatchObject({
      failed: '1.1.0',
      restored: '1.0.0',
      reason: expect.stringMatching(/within 10 s/),
    });
    expect(h.log.join('\n')).toMatch(/Went back to 1\.0\.0/);
  });

  it('goes back at once when the new version dies before it is healthy', async () => {
    s.install('1.1.0');
    await s.store.setPending({ to: '1.1.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': (n) =>
        n === 1 ? { exitAfter: 100, code: EXIT_UPDATED } : { exitAfter: 100, code: 0 },
      '1.1.0': () => ({ exitAfter: 1000, code: 3 }),
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.1.0', '1.0.0']);
    expect(await s.store.rollbackReport()).toMatchObject({
      reason: expect.stringMatching(/code 3/),
    });
  });

  it('never goes to an older version on request: only its own rollback goes back', async () => {
    s.install('0.9.0');
    await s.store.setPending({ to: '0.9.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': (n) =>
        n === 1 ? { exitAfter: 100, code: EXIT_UPDATED } : { exitAfter: 100, code: 0 },
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.0.0']);
    expect(await s.store.current()).toBe('1.0.0');
    expect(h.log.join('\n')).toMatch(/not there \(or not newer\)/);
  });

  it('ignores an update whose files are not on disk', async () => {
    await s.store.setPending({ to: '1.1.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': (n) =>
        n === 1 ? { exitAfter: 100, code: EXIT_UPDATED } : { exitAfter: 100, code: 0 },
    });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.0.0', '1.0.0']);
  });

  it('removes the versions it no longer needs once the new one is healthy', async () => {
    s.install('0.5.0');
    s.install('1.1.0');
    await s.store.setPending({ to: '1.1.0', from: '1.0.0', at: 'now' });
    const h = harness(s.store, {
      '1.0.0': () => ({ exitAfter: 100, code: EXIT_UPDATED }),
      '1.1.0': () => ({ healthyAfter: 1000, exitAfter: 4000, code: 0 }),
    });
    await h.run();
    expect(await s.store.list()).toEqual(['1.0.0', '1.1.0']);
  });

  it('uses the previous version when the current one is not on the disk, and stops when there is none', async () => {
    s.install('1.1.0');
    await s.store.setPrevious('1.1.0');
    await s.store.setCurrent('1.2.0'); // not installed
    const h = harness(s.store, { '1.1.0': () => ({ exitAfter: 100, code: 0 }) });
    expect(await h.run()).toBe(0);
    expect(h.started).toEqual(['1.1.0']);
    expect(await s.store.current()).toBe('1.1.0');

    const t = setup();
    await t.store.setCurrent('2.0.0');
    const g = harness(t.store, {});
    expect(await g.run()).toBe(1);
    expect(g.log.join('\n')).toMatch(/Run the installer again/);
  });

  it('does not accept a version that is not a version from its files', async () => {
    writeFileSync(join(s.root, 'current'), '../../evil\n');
    const h = harness(s.store, {});
    expect(await h.run()).toBe(1);
    expect(h.started).toEqual([]);
  });
});
