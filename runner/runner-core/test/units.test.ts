import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PolicyGate,
  RunnerError,
  Spool,
  checkStandIns,
  publishAsIs,
  resolveStandIns,
  type OutgoingFrame,
} from '../src/index.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama core '));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const code = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(RunnerError);
    return (e as RunnerError).code;
  }
  return undefined;
};

describe('stand-in references', () => {
  const config = {
    events: { httpUrl: 'krama-standin://endpoint/events/agent-events' },
    mcp: { krama: { url: 'krama-standin://endpoint/mcp/mcp' } },
    subAgents: [{ agentCardUrl: 'krama-standin://agent/agt_rev3/.well-known/agent-card.json' }],
    note: 'plain text stays as it is',
    n: 3,
  };

  it('are replaced by the loopback origin that serves them, keeping the path after them', () => {
    const out = resolveStandIns(config, {
      endpoints: { events: 'http://127.0.0.1:4001', mcp: 'http://127.0.0.1:4001/' },
      agents: { agt_rev3: 'http://127.0.0.1:4100' },
    });
    expect(out).toEqual({
      events: { httpUrl: 'http://127.0.0.1:4001/agent-events' },
      mcp: { krama: { url: 'http://127.0.0.1:4001/mcp' } },
      subAgents: [{ agentCardUrl: 'http://127.0.0.1:4100/.well-known/agent-card.json' }],
      note: 'plain text stays as it is',
      n: 3,
    });
    // The original is not touched.
    expect(config.events.httpUrl).toBe('krama-standin://endpoint/events/agent-events');
  });

  it('may name only the endpoints and agents the spawn grants', () => {
    expect(
      code(() => checkStandIns(config, { endpoints: ['events', 'mcp'], agents: ['agt_rev3'] })),
    ).toBeUndefined();
    expect(code(() => checkStandIns(config, { endpoints: ['events'], agents: ['agt_rev3'] }))).toBe(
      'forbidden',
    );
    expect(code(() => checkStandIns(config, { endpoints: ['events', 'mcp'], agents: [] }))).toBe(
      'forbidden',
    );
    expect(
      code(() =>
        checkStandIns({ a: 'krama-standin://endpoint/shell/x' }, { endpoints: [], agents: [] }),
      ),
    ).toBe('invalid_params');
    expect(
      code(() =>
        checkStandIns({ a: 'krama-standin://host/10.0.0.1' }, { endpoints: [], agents: [] }),
      ),
    ).toBe('invalid_params');
  });

  it('cannot be resolved without an address on this runner', () => {
    expect(
      code(() =>
        resolveStandIns(config, {
          endpoints: { events: 'http://127.0.0.1:1', mcp: 'http://127.0.0.1:1' },
          agents: {},
        }),
      ),
    ).toBe('not_found');
  });
});

describe('spool', () => {
  it('keeps arrival order and counts what it holds', () => {
    const s = new Spool<string>((x) => x.length);
    expect(s.push('a')).toBe(true);
    expect(s.push('bb')).toBe(true);
    expect(s.stats()).toEqual({ queued: 2, bytes: 3, accepted: 2, refused: 0 });
    expect(s.peek()).toBe('a');
    expect(s.shift()).toBe('a');
    expect(s.shift()).toBe('bb');
    expect(s.shift()).toBeUndefined();
    expect(s.stats()).toMatchObject({ queued: 0, bytes: 0 });
  });

  it('refuses new entries once full, by count or by bytes, and takes them again when there is room', () => {
    const byCount = new Spool<string>((x) => x.length, { maxEntries: 2 });
    expect([byCount.push('a'), byCount.push('b'), byCount.push('c')]).toEqual([true, true, false]);
    byCount.shift();
    expect(byCount.push('c')).toBe(true);
    expect(byCount.stats()).toMatchObject({ queued: 2, accepted: 3, refused: 1 });

    const byBytes = new Spool<string>((x) => x.length, { maxBytes: 5 });
    expect([byBytes.push('abc'), byBytes.push('def'), byBytes.push('gh')]).toEqual([
      true,
      false,
      true,
    ]);
    expect([byBytes.shift(), byBytes.shift()]).toEqual(['abc', 'gh']);
  });
});

describe('local policy', () => {
  it('allows every backend unless it lists them', () => {
    expect(code(() => new PolicyGate().checkBackend('a2a-codex'))).toBeUndefined();
    const gate = new PolicyGate({ allowedBackends: ['a2a-claude'] });
    expect(code(() => gate.checkBackend('a2a-claude'))).toBeUndefined();
    expect(code(() => gate.checkBackend('a2a-codex'))).toBe('policy_denied');
  });

  it('allows folders only inside its roots', () => {
    const root = tmp();
    const inside = join(root, 'work', 'run 1');
    mkdirSync(inside, { recursive: true });
    const gate = new PolicyGate({ workspaceRoots: [root] });
    expect(code(() => gate.checkPath(root, 'workspaces'))).toBeUndefined();
    expect(code(() => gate.checkPath(inside, 'workspaces'))).toBeUndefined();
    expect(code(() => gate.checkPath(join(inside, 'not yet made'), 'workspaces'))).toBeUndefined();
    expect(code(() => gate.checkPath(join(root, '..', 'elsewhere'), 'workspaces'))).toBe(
      'policy_denied',
    );
    expect(code(() => gate.checkPath(`${root}-sibling`, 'workspaces'))).toBe('policy_denied');
    expect(code(() => new PolicyGate().checkPath(tmpdir(), 'workspaces'))).toBeUndefined();
  });

  it('follows links in the parents of a folder that does not exist yet', (ctx) => {
    const real = tmp();
    const alias = `${real}-alias`;
    try {
      symlinkSync(real, alias, 'junction');
    } catch {
      ctx.skip();
    }
    const gate = new PolicyGate({ workspaceRoots: [real] });
    expect(
      code(() => gate.checkPath(join(alias, 'not yet made', 'deeper'), 'workspaces')),
    ).toBeUndefined();
    const viaAlias = new PolicyGate({ workspaceRoots: [alias] });
    expect(
      code(() => viaAlias.checkPath(join(real, 'not yet made'), 'workspaces')),
    ).toBeUndefined();
  });

  it('compares folders without case on Windows', () => {
    const gate = new PolicyGate({ workspaceRoots: ['C:\\Work'] }, 'win32');
    expect(code(() => gate.checkPath('c:\\work\\run', 'workspaces'))).toBe(
      process.platform === 'win32' ? undefined : 'policy_denied',
    );
  });
});

describe('publish', () => {
  it('sends frames as they are by default', () => {
    const frame: OutgoingFrame = {
      kind: 'agent.status',
      event: {
        agentInstanceId: 'agt_1',
        runId: 'run_1',
        backend: 'a2a-fake',
        role: 'dev',
        status: 'idle',
        type: 'agent.idle',
        at: '2026-12-16T00:00:00.000Z',
      },
    };
    expect(publishAsIs(frame)).toBe(frame);
  });
});
