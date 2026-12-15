import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrgId } from '@kramahq/contract';
import { afterAll, describe, expect, it } from 'vitest';
import { Git, OrgSources, type SourceEvent } from '../src/index.js';

/** Multi-step flows over real `git` processes take seconds each on Windows: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slowIt = it.skipIf(process.env.KRAMA_SLOW_TESTS !== '1');

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const git = new Git({ isolated: true });
const id = {
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'ann@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'ann@example.com',
};
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama org src '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ORG_A = 'org_isolationA' as OrgId;
const ORG_B = 'org_isolationB' as OrgId;

async function remote(files: Record<string, string>) {
  const base = tmp();
  const url = join(base, 'remote.git');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  await git.run(['init', '-q', '--bare', '-b', 'main', url]);
  await git.run(['init', '-q', '-b', 'main'], { cwd: work });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(work, f, '..'), { recursive: true });
    writeFileSync(join(work, f), text);
  }
  await git.run(['add', '-A'], { cwd: work });
  await git.run(['commit', '-q', '-m', 'first'], { cwd: work, env: id });
  await git.run(['push', '-q', url, 'main'], { cwd: work });
  return { url, sha: await git.text(['rev-parse', 'HEAD'], { cwd: work }) };
}

describe.skipIf(!hasGit)('git sources per organisation', () => {
  slowIt(
    'gives each organisation its own mirror, work tree and lock file, even for the same remote',
    async () => {
      const r = await remote({ 'pack/pack.yaml': 'name: x' });
      const base = tmp();
      const events: [OrgId, SourceEvent][] = [];
      const orgs = new OrgSources({
        rootFor: (org) => join(base, org, 'sources'),
        common: { git },
        onEvent: (org, e) => events.push([org, e]),
      });
      const src = { url: r.url, ref: 'main', path: 'pack' };

      const a = await (await orgs.forOrg(ORG_A)).resolve(src);
      // B has not fetched anything: nothing of A's mirror, tree or pin is there for it.
      expect(existsSync(join(base, ORG_B))).toBe(false);
      const sourcesB = await orgs.forOrg(ORG_B);
      expect(await sourcesB.lockfile()).toEqual({});
      expect(readdirSync(join(base, ORG_B, 'sources', 'mirrors'))).toEqual([]);
      expect(readdirSync(join(base, ORG_B, 'sources', 'worktrees'))).toEqual([]);
      await expect(sourcesB.at(src, a.entry.sha)).resolves.toBeTypeOf('string'); // it fetches its own copy

      const b = await sourcesB.resolve(src);
      expect(b.entry.sha).toBe(a.entry.sha);
      expect(b.dir).not.toBe(a.dir);
      expect(b.dir.startsWith(join(base, ORG_B))).toBe(true);
      expect(a.dir.startsWith(join(base, ORG_A))).toBe(true);
      expect(Object.keys(await (await orgs.forOrg(ORG_A)).lockfile())).toHaveLength(1);
      expect(readdirSync(join(base, ORG_A, 'sources', 'mirrors'))).toHaveLength(1);
      expect(readdirSync(join(base, ORG_B, 'sources', 'mirrors'))).toHaveLength(1);
      // What each did is told with its own organisation.
      expect(events.filter(([, e]) => e.type === 'source.pinned').map(([o]) => o)).toEqual([
        ORG_A,
        ORG_B,
      ]);
    },
  );

  it('does not serve one organisation a remote another can reach and it cannot', async () => {
    const r = await remote({ 'a/config.json': '{}' });
    const base = tmp();
    const orgs = new OrgSources({
      rootFor: (org) => join(base, org, 'sources'),
      common: { git },
    });
    const src = { url: r.url, ref: 'main', path: 'a' };
    await (await orgs.forOrg(ORG_A)).resolve(src);
    rmSync(r.url, { recursive: true, force: true }); // the remote is gone: only A has a mirror of it
    await expect((await orgs.forOrg(ORG_B)).resolve(src)).rejects.toThrow();
    await expect((await orgs.forOrg(ORG_A)).resolve(src)).resolves.toBeDefined();
  });

  it('refuses something that is not an organisation, and an organisation the server does not know', async () => {
    const base = tmp();
    const orgs = new OrgSources({
      rootFor: (org) => join(base, org),
      known: (org) => org === ORG_A,
    });
    expect(() => orgs.forOrg('org_../x' as OrgId)).toThrow();
    await expect(orgs.forOrg(ORG_B)).rejects.toMatchObject({ code: 'org_unavailable' });
    expect(existsSync(join(base, ORG_B))).toBe(false);
  });
});
