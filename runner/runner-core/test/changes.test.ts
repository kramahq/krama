import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChangeCapture,
  StateScanner,
  classifyTurnStart,
  resolveChangeLimits,
  unifiedDiff,
  type ChangeSetDraft,
} from '../src/index.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'krama changes '));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const put = (dir: string, path: string, content: string | Uint8Array) => {
  const full = join(dir, ...path.split('/'));
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
};
const META = {
  runId: 'run_1' as const,
  agentInstanceId: 'agt_1' as const,
  workspaceId: 'shared',
  turn: {
    turnId: 'trn_00000001',
    startedAt: '2026-12-16T10:00:00.000Z',
    endedAt: '2026-12-16T10:01:00.000Z',
    endedBy: 'task_state' as const,
  },
};
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const byPath = (d: ChangeSetDraft, p: string) => d.data.files.find((f) => f.path === p);

/** One turn on a folder: `edit` runs between the two looks. */
async function turn(
  dir: string,
  edit: () => void | Promise<void>,
  o: ConstructorParameters<typeof ChangeCapture>[0] = {},
) {
  const capture = new ChangeCapture(o);
  const baseline = await capture.begin(dir);
  await edit();
  return capture.finish(baseline, META);
}

describe('unified diff', () => {
  it('shows what changed with context, in git form', () => {
    const before = 'a\nb\nc\nd\ne\nf\ng\nh\n';
    const after = 'a\nb\nc\nD\ne\nf\ng\nh\n';
    expect(unifiedDiff('x.txt', before, after)).toBe(
      [
        'diff --git a/x.txt b/x.txt',
        '--- a/x.txt',
        '+++ b/x.txt',
        '@@ -1,7 +1,7 @@',
        ' a',
        ' b',
        ' c',
        '-d',
        '+D',
        ' e',
        ' f',
        ' g',
        '',
      ].join('\n'),
    );
  });

  it('knows added and deleted files, and equal text', () => {
    expect(unifiedDiff('n.txt', undefined, 'one\ntwo\n')).toContain('new file mode');
    expect(unifiedDiff('n.txt', undefined, 'one\ntwo\n')).toContain('@@ -0,0 +1,2 @@');
    expect(unifiedDiff('n.txt', 'one\n', undefined)).toContain('deleted file mode');
    expect(unifiedDiff('n.txt', 'same\n', 'same\n')).toBe('');
  });

  it('marks a last line with no newline', () => {
    expect(unifiedDiff('n.txt', 'a\nb', 'a\nc')).toContain('\\ No newline at end of file');
  });

  it('shows a very large rewrite as one block instead of comparing it', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    const d = unifiedDiff('big.txt', a, b);
    expect(d.split('\n').filter((l) => l.startsWith('-a')).length).toBe(3000);
  });
});

describe('what a turn changed in a folder that is not a repository', () => {
  it('lists added, modified, deleted and renamed files with size and hash, and their content', async () => {
    const dir = tmp();
    put(dir, 'keep.txt', 'unchanged\n');
    put(dir, 'edit.txt', 'one\ntwo\nthree\n');
    put(dir, 'gone.txt', 'bye\n');
    put(dir, 'old-name.txt', 'moved content that is long enough\n');
    const r = await turn(dir, () => {
      put(dir, 'edit.txt', 'one\n2\nthree\n');
      put(dir, 'src/new.ts', 'export const a = 1;\n');
      unlinkSync(join(dir, 'gone.txt'));
      renameSync(join(dir, 'old-name.txt'), join(dir, 'new-name.txt'));
    });
    const d = r.draft!;
    expect(r.reason).toBe('changed');
    expect(d.data.method).toBe('snapshot');
    expect(d.data.files.map((f) => [f.path, f.change])).toEqual([
      ['edit.txt', 'modified'],
      ['gone.txt', 'deleted'],
      ['new-name.txt', 'renamed'],
      ['src/new.ts', 'added'],
    ]);
    expect(byPath(d, 'edit.txt')).toMatchObject({
      size: 'one\n2\nthree\n'.length,
      sha256: sha('one\n2\nthree\n'),
      previousSha256: sha('one\ntwo\nthree\n'),
    });
    expect(byPath(d, 'new-name.txt')).toMatchObject({ from: 'old-name.txt' });
    expect(byPath(d, 'gone.txt')).toMatchObject({ previousSha256: sha('bye\n') });
    expect(byPath(d, 'gone.txt')!.sha256).toBeUndefined();
    expect(text(d.bodies.get('src/new.ts'))).toBe('export const a = 1;\n');
    expect(text(d.bodies.get('edit.txt'))).toBe('one\n2\nthree\n');
    // A rename with the same content has no body of its own: the file is already on record.
    expect(d.bodies.has('new-name.txt')).toBe(false);
    const patch = text(d.patch!.bytes)!;
    expect(patch).toContain('-two\n+2');
    expect(patch).toContain('+export const a = 1;');
    expect(patch).toContain('-bye');
  });

  it('says nothing when nothing changed', async () => {
    const dir = tmp();
    put(dir, 'a.txt', 'a');
    const r = await turn(dir, () => undefined);
    expect(r).toEqual({ reason: 'unchanged' });
  });

  it('does not follow into .git or node_modules', async () => {
    const dir = tmp();
    const r = await turn(dir, () => {
      put(dir, 'node_modules/pkg/index.js', 'x');
      put(dir, 'a.txt', 'a');
    });
    expect(r.draft!.data.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('sends a file larger than the limit as a hash and a size, and says why', async () => {
    const dir = tmp();
    const big = 'x'.repeat(2000);
    const r = await turn(dir, () => put(dir, 'big.txt', big), { maxFileBytes: 1000 });
    const f = byPath(r.draft!, 'big.txt')!;
    expect(f).toMatchObject({
      change: 'added',
      size: 2000,
      sha256: sha(big),
      omitted: 'too_large',
    });
    expect(r.draft!.bodies.size).toBe(0);
    expect(r.draft!.data.limits).toEqual({ maxFileBytes: 1000 });
  });

  it('sends a file that is not text as a hash and a size, and says it is binary', async () => {
    const dir = tmp();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    const r = await turn(dir, () => {
      put(dir, 'logo.png', png);
      put(dir, 'latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    });
    expect(byPath(r.draft!, 'logo.png')).toMatchObject({
      binary: true,
      omitted: 'binary',
      sha256: sha(png),
    });
    expect(byPath(r.draft!, 'latin1.txt')).toMatchObject({ binary: true, omitted: 'binary' });
    expect(r.draft!.bodies.size).toBe(0);
    expect(text(r.draft!.patch!.bytes)).toContain('Binary files /dev/null and b/logo.png differ');
  });

  it('stops uploading content when a turn reaches its total', async () => {
    const dir = tmp();
    const r = await turn(
      dir,
      () => {
        put(dir, 'a.txt', 'a'.repeat(60));
        put(dir, 'b.txt', 'b'.repeat(60));
      },
      { maxTurnBytes: 100 },
    );
    expect(byPath(r.draft!, 'a.txt')!.omitted).toBeUndefined();
    expect(byPath(r.draft!, 'b.txt')!.omitted).toBe('turn_limit');
  });

  it("a machine's policy can only lower the limit, and can keep named files from being uploaded", async () => {
    expect(
      resolveChangeLimits({ maxFileBytes: 500, policy: { maxFileBytes: 2000 } }).maxFileBytes,
    ).toBe(500);
    expect(resolveChangeLimits({ policy: { maxFileBytes: 100 } }).maxFileBytes).toBe(100);
    expect(resolveChangeLimits().maxFileBytes).toBe(1024 * 1024);
    const dir = tmp();
    const r = await turn(
      dir,
      () => {
        put(dir, '.env', 'KEY=value-that-stays-here');
        put(dir, 'ok.txt', 'fine');
        put(dir, 'long.txt', 'z'.repeat(300));
      },
      { policy: { maxFileBytes: 200, allowContent: (p) => p !== '.env' } },
    );
    expect(byPath(r.draft!, '.env')).toMatchObject({
      omitted: 'policy',
      sha256: sha('KEY=value-that-stays-here'),
    });
    expect(byPath(r.draft!, 'long.txt')!.omitted).toBe('too_large');
    expect(text(r.draft!.bodies.get('ok.txt'))).toBe('fine');
    expect(r.draft!.bodies.has('.env')).toBe(false);
  });

  it('lists at most as many files as it may and counts the rest', async () => {
    const dir = tmp();
    const r = await turn(
      dir,
      () => {
        for (let i = 0; i < 7; i++) put(dir, `f/${i}.txt`, `${i}`);
      },
      { maxListedFiles: 5 },
    );
    expect(r.draft!.data.files).toHaveLength(5);
    expect(r.draft!.data.omittedFiles).toBe(2);
    // The protocol's own limit is the most it can be set to.
    expect(resolveChangeLimits({ maxListedFiles: 5000 }).maxListedFiles).toBe(2000);
  });

  it('does not follow a link out of the folder', async () => {
    const dir = tmp();
    const outside = tmp();
    put(outside, 'secret.txt', 'outside the workspace');
    try {
      const { symlinkSync } = await import('node:fs');
      symlinkSync(outside, join(dir, 'link'), 'junction');
    } catch {
      return; // links are not allowed here
    }
    const r = await turn(dir, () => put(dir, 'a.txt', 'a'));
    expect(r.draft!.data.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('shows the change of a file that was only read at the start of the turn', async () => {
    const dir = tmp();
    put(dir, 'edit.txt', 'x\ny\n');
    // A change is seen by size and time. Written in the same tick of a coarse clock (Windows), both would be the same.
    utimesSync(join(dir, 'edit.txt'), new Date(0), new Date(0));
    const capture = new ChangeCapture();
    const baseline = await capture.begin(dir);
    put(dir, 'edit.txt', 'x\nz\n');
    const r = await capture.finish(baseline, META);
    expect(text(r.draft!.patch!.bytes)).toContain('-y\n+z');
  });
});

const gitOk = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe' },
  )
    .toString()
    .trim();

describe.skipIf(!gitOk)('what a turn changed in a git repository', () => {
  function repo(): string {
    const dir = tmp();
    git(dir, 'init', '-q', '-b', 'work');
    put(dir, '.gitignore', 'dist/\n');
    put(dir, 'README.md', 'hello\nworld\n');
    put(dir, 'src/app.ts', 'export const a = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'first');
    return dir;
  }

  it('lists files with git, so ignored files are not part of it', async () => {
    const dir = repo();
    const r = await turn(dir, () => {
      put(dir, 'README.md', 'hello\nthere\n');
      put(dir, 'notes.txt', 'untracked');
      put(dir, 'dist/out.js', 'ignored');
    });
    const d = r.draft!;
    expect(d.data.method).toBe('git');
    expect(d.data.files.map((f) => [f.path, f.change])).toEqual([
      ['README.md', 'modified'],
      ['notes.txt', 'added'],
    ]);
    expect(text(d.patch!.bytes)).toContain('-world\n+there');
  });

  it('tells the commits of a turn, and finds the old text of a file in the last commit', async () => {
    const dir = repo();
    // The earlier contents are not kept in memory (cache off), so the old text comes from git.
    const r = await turn(
      dir,
      () => {
        put(dir, 'src/app.ts', 'export const a = 2;\n');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '-m', 'second');
        put(dir, 'src/app.ts', 'export const a = 3;\n');
      },
      { cacheBytes: 0 },
    );
    const d = r.draft!;
    expect(d.data.git?.before).toMatch(/^[0-9a-f]{40}/);
    expect(d.data.git?.after).toMatch(/^[0-9a-f]{40}/);
    expect(d.data.git!.before).not.toBe(d.data.git!.after);
    // Before the turn the file was as committed first; the commit in the turn is part of what changed.
    expect(text(d.patch!.bytes)).toContain('-export const a = 1;\n+export const a = 3;');
  });

  it('a deleted tracked file is a deletion', async () => {
    const dir = repo();
    const r = await turn(dir, () => unlinkSync(join(dir, 'README.md')));
    expect(r.draft!.data.files.map((f) => [f.path, f.change])).toEqual([['README.md', 'deleted']]);
  });
});

describe('A2A traffic', () => {
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

  it('a message to an agent starts a turn, in either spelling of A2A', () => {
    expect(
      classifyTurnStart(
        'POST',
        '/',
        enc({ jsonrpc: '2.0', method: 'message/send', params: { message: { messageId: 'm1' } } }),
      ),
    ).toEqual({ messageId: 'm1' });
    expect(
      classifyTurnStart(
        'POST',
        '/',
        enc({
          jsonrpc: '2.0',
          method: 'SendStreamingMessage',
          params: { message: { messageId: 'm2', taskId: 't1' } },
        }),
      ),
    ).toEqual({ messageId: 'm2', taskId: 't1' });
    expect(
      classifyTurnStart('POST', '/message:send', enc({ message: { messageId: 'm3' } })),
    ).toEqual({ messageId: 'm3' });
    expect(
      classifyTurnStart('POST', '/', enc({ method: 'tasks/get', params: { id: 't' } })),
    ).toBeUndefined();
    expect(classifyTurnStart('GET', '/.well-known/agent-card.json', undefined)).toBeUndefined();
    expect(classifyTurnStart('POST', '/', new TextEncoder().encode('not json'))).toBeUndefined();
  });

  const run = (type: string, chunks: string[]) => {
    const seen: string[] = [];
    const s = new StateScanner(type, (x) => seen.push(`${x.taskId ?? ''}:${x.state}`));
    for (const c of chunks) s.push(new TextEncoder().encode(c));
    s.end();
    return seen;
  };

  it('reads the state of a task in a JSON answer (0.3 and 1.0)', () => {
    expect(
      run('application/json', [
        JSON.stringify({ result: { kind: 'task', id: 'T', status: { state: 'input-required' } } }),
      ]),
    ).toEqual(['T:input-required']);
    expect(
      run('application/json', [
        JSON.stringify({ task: { id: 'T2', status: { state: 'TASK_STATE_COMPLETED' } } }),
      ]),
    ).toEqual(['T2:completed']);
    expect(
      run('application/json', [JSON.stringify({ result: { kind: 'message', parts: [] } })]),
    ).toEqual([]);
  });

  it('reads the states in a stream of events, however the chunks fall', () => {
    const ev = (o: unknown) => `data: ${JSON.stringify({ result: o })}\n\n`;
    const body =
      ev({ kind: 'status-update', taskId: 'T', status: { state: 'working' } }) +
      ev({ kind: 'status-update', taskId: 'T', status: { state: 'completed' }, final: true });
    const cut = Math.floor(body.length / 3);
    expect(
      run('text/event-stream', [body.slice(0, cut), body.slice(cut, cut + 7), body.slice(cut + 7)]),
    ).toEqual(['T:working', 'T:completed']);
  });

  it('does not take what an agent said for a state', () => {
    expect(
      run('application/json', [
        JSON.stringify({
          result: {
            id: 'T',
            status: { state: 'working' },
            history: [{ status: { state: 'completed' } }],
          },
        }),
      ]),
    ).toEqual(['T:working']);
  });
});
