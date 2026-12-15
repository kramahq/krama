import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { WorkspaceError } from '@kramahq/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentRunners, type AgentRunners } from '../src/agents/runners.js';

/** The workspace port as the server wires it: the hub asks the in-process runner over the in-memory link. */
let dir: string;
let runners: AgentRunners;
let shared: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'krama workspace port '));
  runners = createAgentRunners({
    orgId: 'org_local',
    backends: new BackendRegistry(),
    runtime: {
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: dir,
    },
    endpoints: () => ({}),
    events: () => undefined,
  });
  await runners.start();
  shared = join(dir, 'workspaces', 'runs', 'run_1', 'shared');
  mkdirSync(join(shared, 'src'), { recursive: true });
  mkdirSync(join(dir, 'workspaces', 'runs', 'run_1', 'agents', 'agt_p'), { recursive: true });
  writeFileSync(join(shared, 'src', 'a.txt'), 'abcdefghij');
  writeFileSync(join(shared, 'big.bin'), Buffer.alloc(600 * 1024, 7));
});
afterAll(async () => {
  await runners.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const code = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(WorkspaceError);
  return (e as WorkspaceError).code;
};

describe('the workspace port, answered by the in-process runner', () => {
  it('lists, browses and reads in ranges, as the runner sees its own disk', async () => {
    const w = runners.workspaces;
    expect((await w.list('run_1')).map((x) => [x.id, x.mode])).toEqual([
      ['shared', 'shared'],
      ['agt_p', 'isolated'],
    ]);
    expect(await w.list('run_2')).toEqual([]);

    const tree = await w.tree('run_1', 'shared');
    expect(tree.entries.map((e) => `${e.type}:${e.path}`)).toEqual(['dir:src', 'file:big.bin']);
    expect((await w.tree('run_1', 'shared', 'src')).entries).toEqual([
      { name: 'a.txt', path: 'src/a.txt', type: 'file', size: 10 },
    ]);

    const part = await w.read('run_1', 'shared', 'src/a.txt', { offset: 2, maxBytes: 3 });
    expect(Buffer.from(part.bytes).toString()).toBe('cde');
    expect(part).toMatchObject({ size: 10, offset: 2, eof: false });
    // A big file arrives a piece at a time: one answer never fills a frame of the link.
    const first = await w.read('run_1', 'shared', 'big.bin', { maxBytes: 512 * 1024 });
    expect(first.size).toBe(600 * 1024);
    expect(first.bytes.length).toBeLessThanOrEqual(256 * 1024);
    expect(first.eof).toBe(false);
    let got = first.bytes.length;
    for (let r = first; !r.eof;) {
      r = await w.read('run_1', 'shared', 'big.bin', { offset: got });
      got += r.bytes.length;
    }
    expect(got).toBe(600 * 1024);

    expect(await w.gitStatus('run_1', 'shared')).toEqual({ files: [] });
    expect(await w.diff('run_1', 'shared')).toEqual({ base: 'HEAD', diff: '', truncated: false });
  });

  it('never leaves the workspace', async () => {
    const w = runners.workspaces;
    expect(await code(w.read('run_1', 'shared', '../../../../etc/passwd'))).toBe('forbidden');
    expect(await code(w.read('run_1', 'shared', '/etc/passwd'))).toBe('invalid');
    expect(await code(w.read('run_1', 'shared', 'C:\\Windows\\win.ini'))).toBe('invalid');
    expect(await code(w.tree('run_1', '..'))).toBe('not_found');
    expect(await code(w.tree('run_1', 'nope'))).toBe('not_found');
    expect(await code(w.read('run_1', 'shared', 'src'))).toBe('invalid');
  });
});
