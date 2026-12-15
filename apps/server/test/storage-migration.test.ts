import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { ORG_LOCAL } from '@kramahq/contract';
import { Git, Sources } from '@kramahq/git';
import { afterAll, describe, expect, it } from 'vitest';
import { createKrama } from '../src/index.js';
import { ORG_STORES, migrateLocalStorage, orgStorePath } from '../src/storage.js';

/** Starting a server on an older home takes seconds: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env.KRAMA_SLOW_TESTS === '1';
const slowIt = it.skipIf(!slow);

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const git = new Git({ isolated: true });
const ident = {
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'a@example.com',
};
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama migrate '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

describe('moving a local install’s files into org_local’s place', () => {
  it('moves every kind, keeps the bytes, and does nothing the second time', async () => {
    const home = tmp();
    write(join(home, 'artifacts', 'ab', 'cd', 'abcd1'), 'artifact bytes');
    write(join(home, 'audit-blobs', 'ef', '01', 'ef011'), 'blob bytes');
    write(join(home, 'packs', 'registry.json'), '{"version":1,"packs":[]}');
    write(join(home, 'agent-pool', 'registry.json'), '{"agents":[]}');
    write(join(home, 'sources', 'lock.json'), '{"version":1,"sources":{}}');
    write(join(home, 'db', 'untouched'), 'the database stays');

    const first = await migrateLocalStorage(home);
    expect(first.moved.sort()).toEqual([...ORG_STORES].sort());
    expect(first.conflicts).toEqual([]);
    const at = (store: (typeof ORG_STORES)[number], ...rest: string[]) =>
      join(orgStorePath(home, ORG_LOCAL, store), ...rest);
    expect(readFileSync(at('artifacts', 'ab', 'cd', 'abcd1'), 'utf8')).toBe('artifact bytes');
    expect(readFileSync(at('audit-blobs', 'ef', '01', 'ef011'), 'utf8')).toBe('blob bytes');
    expect(existsSync(at('packs', 'registry.json'))).toBe(true);
    expect(existsSync(at('agent-pool', 'registry.json'))).toBe(true);
    expect(existsSync(at('sources', 'lock.json'))).toBe(true);
    for (const s of ORG_STORES) expect(existsSync(join(home, s))).toBe(false);
    expect(existsSync(join(home, 'db', 'untouched'))).toBe(true);

    const second = await migrateLocalStorage(home);
    expect(second).toEqual({ moved: [], conflicts: [], repaired: 0 });
    expect(readFileSync(at('artifacts', 'ab', 'cd', 'abcd1'), 'utf8')).toBe('artifact bytes');
  });

  it('finishes a move that stopped half way, and never overwrites what is already there', async () => {
    const home = tmp();
    // A crash left some blobs in the new place and some in the old, and a registry in both.
    write(join(orgStorePath(home, ORG_LOCAL, 'artifacts'), 'ab', 'cd', 'new1'), 'new');
    write(join(home, 'artifacts', 'ab', 'cd', 'old1'), 'old');
    write(join(home, 'artifacts', 'ab', 'cd', 'new1'), 'new');
    write(join(orgStorePath(home, ORG_LOCAL, 'packs'), 'registry.json'), 'current');
    write(join(home, 'packs', 'registry.json'), 'stale');

    const out = await migrateLocalStorage(home);
    expect(out.conflicts).toEqual([join(home, 'packs', 'registry.json')]);
    const art = orgStorePath(home, ORG_LOCAL, 'artifacts');
    expect(readFileSync(join(art, 'ab', 'cd', 'old1'), 'utf8')).toBe('old');
    expect(readFileSync(join(art, 'ab', 'cd', 'new1'), 'utf8')).toBe('new');
    expect(
      readFileSync(join(orgStorePath(home, ORG_LOCAL, 'packs'), 'registry.json'), 'utf8'),
    ).toBe('current');
    expect(readFileSync(join(home, 'packs', 'registry.json'), 'utf8')).toBe('stale'); // left for a person
    expect(existsSync(join(home, 'artifacts'))).toBe(false);
  });

  it.skipIf(!hasGit)('keeps pinned git work trees working after the move', async () => {
    const home = tmp();
    const base = tmp();
    const url = join(base, 'remote.git');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    await git.run(['init', '-q', '--bare', '-b', 'main', url]);
    await git.run(['init', '-q', '-b', 'main'], { cwd: work });
    write(join(work, 'p', 'krama-pack.yaml'), 'name: p');
    await git.run(['add', '-A'], { cwd: work });
    await git.run(['commit', '-q', '-m', 'first'], { cwd: work, env: ident });
    await git.run(['push', '-q', url, 'main'], { cwd: work });

    // What an older server had: sources at `<home>/sources`, with a work tree linked to its mirror by absolute paths.
    const old = await Sources.open({ root: join(home, 'sources'), git });
    const src = { url, ref: 'main', path: 'p' };
    const pinned = await old.resolve(src);

    const out = await migrateLocalStorage(home);
    expect(out.repaired).toBeGreaterThan(0);
    const now = await Sources.open({ root: orgStorePath(home, ORG_LOCAL, 'sources'), git });
    const again = await now.resolve(src); // from the lock file, with no network
    expect(again.changed).toBe(false);
    expect(again.entry.sha).toBe(pinned.entry.sha);
    expect(again.dir.startsWith(orgStorePath(home, ORG_LOCAL, 'sources'))).toBe(true);
    const tree = join(orgStorePath(home, ORG_LOCAL, 'sources'), 'worktrees', pinned.entry.sha);
    expect(await git.text(['rev-parse', 'HEAD'], { cwd: tree })).toBe(pinned.entry.sha);
    expect(await git.text(['status', '--porcelain'], { cwd: tree })).toBe('');
    // The mirror knows the tree where it is now, so git does not prune it.
    const mirror = join(orgStorePath(home, ORG_LOCAL, 'sources'), 'mirrors');
    const [name] = (await import('node:fs')).readdirSync(mirror);
    const listed = await git.text(['worktree', 'list', '--porcelain'], {
      cwd: join(mirror, name!),
    });
    expect(listed.replace(/\\/g, '/')).toContain(
      join(orgStorePath(home, ORG_LOCAL, 'sources'), 'worktrees', pinned.entry.sha).replace(
        /\\/g,
        '/',
      ),
    );
    expect((await migrateLocalStorage(home)).repaired).toBe(0);
  });

  slowIt(
    'a server started on an older home finds its artifacts and transcript where they were',
    async () => {
      const home = tmp();
      const start = () =>
        createKrama({ home, packs: [], definitions: [], backends: BackendRegistry.withBuiltins() });
      let krama = await start();
      const art = await krama.forOrg(ORG_LOCAL).ports.artifacts.put({
        runId: 'run_old',
        name: 'old.txt',
        type: 'file',
        mediaType: 'text/plain',
        producer: { type: 'user', id: 'u_local' },
        bytes: new TextEncoder().encode('from the old layout'),
      });
      await krama.transcripts.forOrg(ORG_LOCAL).record({
        runId: 'run_old',
        actor: { type: 'user', id: 'u_local' },
        kind: 'message.user',
        source: 'api',
        sourceEventId: 'm1',
        payload: { text: 'z'.repeat(40_000) },
      });
      await krama.close();
      // Put the files back where a server before organisations kept them.
      for (const s of ['artifacts', 'audit-blobs', 'packs'] as const)
        if (existsSync(orgStorePath(home, ORG_LOCAL, s)))
          renameSync(orgStorePath(home, ORG_LOCAL, s), join(home, s));
      rmSync(join(home, 'orgs'), { recursive: true, force: true });

      krama = await start();
      try {
        const content = await krama.forOrg(ORG_LOCAL).ports.artifacts.read(art.id);
        expect(new TextDecoder().decode(content!.bytes)).toBe('from the old layout');
        const records = await krama.forOrg(ORG_LOCAL).ports.ledger!.read('run:run_old');
        const blob = records.find((r) => r.blob)!.blob!;
        expect(await krama.forOrg(ORG_LOCAL).ports.auditBlobs!.has(blob.sha256)).toBe(true);
        expect(existsSync(join(home, 'artifacts'))).toBe(false);
        expect(existsSync(join(home, 'audit-blobs'))).toBe(false);
      } finally {
        await krama.close();
      }
    },
    60_000,
  );
});
