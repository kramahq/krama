import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunnerError, WorkspaceFiles, parseGitStatus, workspaceIdOf } from '../src/index.js';

let dir: string;
let root: string;
let shared: string;
let files: WorkspaceFiles;

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'krama workspaces '));
  root = join(dir, 'workspaces');
  shared = join(root, 'runs', 'run_1', 'shared');
  mkdirSync(join(shared, 'src'), { recursive: true });
  mkdirSync(join(root, 'runs', 'run_1', 'agents', 'agt_private'), { recursive: true });
  writeFileSync(join(shared, 'README.md'), '# Notes\nhello\n');
  writeFileSync(join(shared, 'src', 'index.ts'), 'export const x = 1;\n');
  writeFileSync(join(shared, 'blob.bin'), Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  files = new WorkspaceFiles({
    root,
    agentsOf: () => [{ id: 'agt_1', workspacePath: shared }],
    limits: { maxTreeEntries: 3 },
  });
});
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const refusal = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(RunnerError);
  return (e as RunnerError).code;
};

describe('a runner shows the workspaces of a run', () => {
  it('lists the shared and the private ones, with the agents that work in them', async () => {
    expect(await files.list('run_1')).toEqual([
      { id: 'shared', mode: 'shared', agents: ['agt_1'] },
      { id: 'agt_private', mode: 'isolated', agents: ['agt_private'] },
    ]);
    expect(await files.list('run_none')).toEqual([]);
  });

  it('names a workspace one way everywhere: an agent reports the id `workspace.list` gives', async () => {
    const private_ = join(root, 'runs', 'run_1', 'agents', 'agt_private');
    expect(workspaceIdOf(root, shared)).toBe('shared');
    expect(workspaceIdOf(root, private_)).toBe('agt_private');
    for (const w of await files.list('run_1')) {
      const dirOf = w.mode === 'shared' ? shared : join(root, 'runs', 'run_1', 'agents', w.id);
      expect(workspaceIdOf(root, dirOf)).toBe(w.id);
      // ... and `workspace.tree` takes it as it is.
      await expect(files.tree('run_1', workspaceIdOf(root, dirOf)!, '')).resolves.toBeDefined();
    }
    // Never a path, and nothing outside the layout.
    expect(workspaceIdOf(root, join(root, 'runs', 'run_1'))).toBeUndefined();
    expect(workspaceIdOf(root, join(shared, 'src'))).toBeUndefined();
    expect(workspaceIdOf(root, join(dir, 'elsewhere'))).toBeUndefined();
    expect(workspaceIdOf(root, root)).toBeUndefined();
  });

  it('browses a directory, folders first, and says when it cut the list', async () => {
    const t = await files.tree('run_1', 'shared', '');
    expect(t.entries.map((e) => `${e.type}:${e.name}`)).toEqual([
      'dir:src',
      'file:blob.bin',
      'file:README.md',
    ]);
    expect(t.truncated).toBe(false);
    expect((await files.tree('run_1', 'shared', 'src')).entries).toEqual([
      { name: 'index.ts', path: 'src/index.ts', type: 'file', size: 20 },
    ]);
    writeFileSync(join(shared, 'fourth.txt'), 'x');
    const cut = await files.tree('run_1', 'shared', '');
    expect(cut).toMatchObject({ truncated: true });
    expect(cut.entries).toHaveLength(3);
    rmSync(join(shared, 'fourth.txt'));
    expect(await refusal(files.tree('run_1', 'shared', 'README.md'))).toBe('invalid_params');
    expect(await refusal(files.tree('run_1', 'shared', 'missing'))).toBe('not_found');
  });

  it('reads a file in ranges and never more than its limit in one answer', async () => {
    const whole = await files.read('run_1', 'shared', 'blob.bin', 0, 1000);
    expect(whole).toMatchObject({ sizeBytes: 256, offset: 0, eof: true });
    expect([...Buffer.from(whole.data, 'base64')]).toEqual(
      Array.from({ length: 256 }, (_, i) => i),
    );
    expect(Date.parse(whole.modifiedAt)).toBeGreaterThan(0);

    const part = await files.read('run_1', 'shared', 'blob.bin', 10, 5);
    expect([...Buffer.from(part.data, 'base64')]).toEqual([10, 11, 12, 13, 14]);
    expect(part.eof).toBe(false);

    const small = new WorkspaceFiles({ root, agentsOf: () => [], limits: { maxReadBytes: 16 } });
    const capped = await small.read('run_1', 'shared', 'blob.bin', 0, 1000);
    expect(Buffer.from(capped.data, 'base64')).toHaveLength(16);
    expect(capped.eof).toBe(false);
    const past = await files.read('run_1', 'shared', 'blob.bin', 256, 10);
    expect(past).toMatchObject({ data: '', eof: true });
    expect(await refusal(files.read('run_1', 'shared', 'src', 0, 10))).toBe('invalid_params');
  });

  it('refuses a path that is not inside the workspace, before and after links are followed', async () => {
    writeFileSync(join(dir, 'secret.txt'), 'top secret');
    const bad: [string, string][] = [
      ['../../../../secret.txt', 'forbidden'],
      ['src/../../shared/../../../../secret.txt', 'forbidden'],
      ['..', 'forbidden'],
      ['/etc/passwd', 'invalid_params'],
      ['C:/Windows/win.ini', 'invalid_params'],
      ['C:\\Windows\\win.ini', 'invalid_params'],
      ['\\\\server\\share\\x', 'invalid_params'],
      ['src\\index.ts', 'invalid_params'],
      ['a\0b', 'invalid_params'],
    ];
    for (const [path, code] of bad)
      expect(await refusal(files.read('run_1', 'shared', path, 0, 10))).toBe(code);
    for (const [wid, code] of [
      ['..', 'not_found'],
      ['a/b', 'not_found'],
      ['nope', 'not_found'],
    ] as const)
      expect(await refusal(files.tree('run_1', wid, ''))).toBe(code);
    expect(await refusal(files.tree('..', 'shared', ''))).toBe('not_found');

    let linked = false;
    try {
      symlinkSync(join(dir, 'secret.txt'), join(shared, 'escape.txt'));
      symlinkSync(dir, join(shared, 'escape-dir'));
      linked = true;
    } catch {
      // links need a privilege on some systems; the rest still holds
    }
    if (linked) {
      expect(await refusal(files.read('run_1', 'shared', 'escape.txt', 0, 10))).toBe('forbidden');
      expect(await refusal(files.read('run_1', 'shared', 'escape-dir/secret.txt', 0, 10))).toBe(
        'forbidden',
      );
      expect(await refusal(files.tree('run_1', 'shared', 'escape-dir'))).toBe('forbidden');
      const names = (
        await new WorkspaceFiles({ root, agentsOf: () => [] }).tree('run_1', 'shared', '')
      ).entries.map((e) => e.name);
      expect(names).not.toContain('escape.txt');
      expect(names).not.toContain('escape-dir');
    }
  });

  it('refuses what Windows would open as a device or an alternate stream', async () => {
    const win = new WorkspaceFiles({ root, agentsOf: () => [], platform: 'win32' });
    for (const path of [
      'nul',
      'CON.txt',
      'src/aux',
      'com1',
      'LPT3.log',
      'nul. ',
      'README.md:stream',
    ])
      expect(await refusal(win.read('run_1', 'shared', path, 0, 10))).toBe('invalid_params');
    // An ordinary name is untouched.
    expect((await win.read('run_1', 'shared', 'README.md', 0, 4)).sizeBytes).toBeGreaterThan(0);
  });

  it.skipIf(!gitAvailable)(
    'reports git state, and nothing outside a repository of its own',
    async () => {
      expect(await files.gitStatus('run_1', 'shared')).toEqual({ files: [] });
      expect(await files.diff('run_1', 'shared', undefined)).toEqual({
        base: 'HEAD',
        diff: '',
        truncated: false,
      });
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.com',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd: shared, stdio: 'ignore' },
        );
      git('init', '-q', '-b', 'work');
      git('add', 'README.md', 'src');
      git('commit', '-q', '-m', 'first');
      writeFileSync(join(shared, 'README.md'), '# Notes\nchanged\n');
      writeFileSync(join(shared, 'fresh.txt'), 'new');
      const status = await files.gitStatus('run_1', 'shared');
      expect(status.branch).toBe('work');
      expect(status.files).toContainEqual({ path: 'README.md', status: 'modified' });
      expect(status.files).toContainEqual({ path: 'fresh.txt', status: 'untracked' });
      const diff = await files.diff('run_1', 'shared', undefined);
      expect(diff.diff).toContain('+changed');
      expect(await refusal(files.diff('run_1', 'shared', '--output=/tmp/x'))).toBe(
        'invalid_params',
      );
      expect(await files.diff('run_1', 'shared', 'nope-nope')).toEqual({
        base: 'nope-nope',
        diff: '',
        truncated: false,
      });

      const tiny = new WorkspaceFiles({ root, agentsOf: () => [], limits: { maxDiffBytes: 10 } });
      expect(await tiny.diff('run_1', 'shared', undefined)).toMatchObject({
        diff: '',
        truncated: true,
      });
    },
  );

  it('parses porcelain status', () => {
    expect(
      parseGitStatus('## main...origin/main [ahead 1]\0 M a.ts\0R  new.ts\0old.ts\0?? n.txt\0'),
    ).toEqual({
      branch: 'main',
      files: [
        { path: 'a.ts', status: 'modified' },
        { path: 'new.ts', status: 'renamed' },
        { path: 'n.txt', status: 'untracked' },
      ],
    });
  });
});
