import { describe, expect, it } from 'vitest';
import { runnerMain } from '../src/cli.js';
import type { RunnerEvents, RunnerHandle } from '../src/runner-factory.js';
import { readState } from '../src/state.js';
import { files } from '../src/paths.js';
import { fakeAuthServer, ISSUER } from './fake-server.js';
import { testHost } from './helpers.js';

const realFetch = globalThis.fetch;
const approve = async (url: string) => {
  const u = new URL(url);
  const back = new URL(u.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', 'c');
  back.searchParams.set('state', u.searchParams.get('state')!);
  back.searchParams.set('iss', ISSUER);
  await (await realFetch(back)).text();
};

/** A runner that does what the test says once started. */
const fakeRunner = (
  script: (
    emit: <E extends keyof RunnerEvents>(e: E, v: RunnerEvents[E]) => void,
    state: { stop: () => void },
  ) => void,
) => {
  const handlers: Record<string, ((v: never) => void)[]> = {};
  const handle: RunnerHandle = {
    on: (e, fn) => void (handlers[e] ??= []).push(fn as never),
    start: async () => {
      script((e, v) => handlers[e]?.forEach((f) => f(v as never)), { stop: () => resolveStop() });
    },
    shutdown: async () => undefined,
  };
  return handle;
};

const attached = async (createRunner: () => RunnerHandle) => {
  const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approve, createRunner });
  expect(await runnerMain(['connect', '--server', ISSUER, '--yes', '--no-start'], t.host)).toBe(0);
  t.out.length = 0;
  return t;
};

describe('krama runner run', () => {
  it('says "attach again" and exits 10 when the control plane closes with revoked', async () => {
    const t = await attached(() =>
      fakeRunner((emit) => emit('disconnected', { code: 'revoked', message: 'gone' })),
    );
    expect(await runnerMain(['run'], t.host)).toBe(10);
    expect(t.text()).toContain(`krama runner connect --server ${ISSUER}`);
  });

  it('treats a rejected hello with revoked the same way', async () => {
    const t = await attached(() =>
      fakeRunner((emit) => emit('rejected', { code: 'revoked', message: 'no' })),
    );
    expect(await runnerMain(['run'], t.host)).toBe(10);
  });

  it('tells the person to check the clock when the server answers unauthorized', async () => {
    const t = await attached(() =>
      fakeRunner((emit) => {
        emit('rejected', { code: 'unauthorized', message: 'proof too old' });
        setTimeout(() => emit('stopped', { code: 'going_away', message: 'bye' }), 5);
      }),
    );
    expect(await runnerMain(['run'], t.host)).toBe(0);
    expect(t.text()).toMatch(/clock/);
  });

  it('records its state for status, and clears it when it stops', async () => {
    let seen: unknown;
    const t = await attached(() =>
      fakeRunner((emit) => {
        emit('session', { status: 'new', id: 's1', protocol: 1 });
        // The state is written in the background: wait until it says connected (a loaded machine is slow).
        void (async () => {
          const until = Date.now() + 10_000;
          do {
            await new Promise((r) => setTimeout(r, 10));
            seen = await readState(files(t.host.dirs).state);
          } while (
            (seen as { connection?: string } | undefined)?.connection !== 'connected' &&
            Date.now() < until
          );
          emit('stopped', { code: 'going_away', message: 'bye' });
        })();
      }),
    );
    expect(await runnerMain(['run', '--verbose'], t.host)).toBe(0);
    expect(seen).toMatchObject({ connection: 'connected', sessionId: 's1' });
    expect(await readState(files(t.host.dirs).state)).toBeUndefined();
    expect(t.text()).toContain('Connected to krama.example');
  });

  it('records that it reaches Krama through the fallback, and status says so in plain words and in detail', async () => {
    let seen: unknown;
    let plain = '';
    let verbose = '';
    const t = await attached(() =>
      fakeRunner((emit) => {
        emit('disconnected', { message: 'refused' });
        emit('rescue', { active: true, reason: 'ws_refused', attempts: 3 });
        void (async () => {
          const until = Date.now() + 10_000;
          do {
            await new Promise((r) => setTimeout(r, 10));
            seen = await readState(files(t.host.dirs).state);
          } while (!(seen as { fallback?: unknown } | undefined)?.fallback && Date.now() < until);
          // What another terminal sees while it runs.
          const out = t.out.length;
          (t.host as { isProcessAlive: () => boolean }).isProcessAlive = () => true;
          await runnerMain(['status'], t.host);
          plain = t.out.slice(out).join('\n');
          const more = t.out.length;
          await runnerMain(['status', '--verbose'], t.host);
          verbose = t.out.slice(more).join('\n');
          // Back on its WebSocket: the fallback is over.
          emit('rescue', { active: false });
          emit('session', { status: 'resumed', id: 's2', protocol: 1 });
          do {
            await new Promise((r) => setTimeout(r, 10));
            seen = await readState(files(t.host.dirs).state);
          } while (
            (seen as { connection?: string } | undefined)?.connection !== 'connected' &&
            Date.now() < until
          );
          emit('stopped', { code: 'going_away', message: 'bye' });
        })();
      }),
    );
    expect(await runnerMain(['run'], t.host)).toBe(0);
    expect(plain).toContain('reaching Krama through the fallback');
    expect(plain).toContain('refuses WebSocket connections');
    expect(verbose).toMatch(/Fallback\s+in use since .*: ws_refused, 3 failed attempts in a row/);
    expect((seen as { fallback?: unknown }).fallback).toBeUndefined();
  });

  it('is not attached: says how to attach and exits 10', async () => {
    const t = testHost();
    expect(await runnerMain(['run'], t.host)).toBe(10);
    expect(t.errText()).toContain('krama runner connect --server');
  });
});
