/**
 * The git home: the repositories what an organisation's people make in the app is kept in. Without git: which addresses
 * are accepted, that a credential is a name and never part of an address, a file or the record, and that an
 * organisation's settings are its own. Over real git (the slow set): a write commits its own directory and nothing else,
 * the push is a step with a state, a failed push keeps the commit and can be tried again, two writers to one repository
 * never overwrite each other and nothing is forced, and what was committed can be read before it is pushed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Git, Sources, type Person } from '@kramahq/git';
import { afterAll, describe, expect, it } from 'vitest';
import {
  GitHome,
  checkHomeUrl,
  credentialEnv,
  homeAgentDir,
  homePackDir,
  scrub,
} from '../src/git-home/service.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
/** Flows over real `git` processes take seconds each on Windows: they run with KRAMA_SLOW_TESTS=1, as CI and releases do. */
const slow = process.env['KRAMA_SLOW_TESTS'] === '1';

const git = new Git({ isolated: true });
const ann = {
  person: { name: 'Ann Author', email: 'ann@example.com' } satisfies Person,
  actor: { type: 'user' as const, id: 'u_ann', name: 'Ann', role: 'admin' },
};
const bob = {
  person: { name: 'Bob Builder', email: 'bob@example.com' } satisfies Person,
  actor: { type: 'user' as const, id: 'u_bob', name: 'Bob', role: 'author' },
};
const TOKEN = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'krama home '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 3 })));

type Audited = { kind: string; detail: Record<string, unknown> };
async function home(
  o: { dir?: string; audited?: Audited[]; secrets?: Record<string, string>; local?: boolean } = {},
) {
  const audited = o.audited ?? [];
  const dir = o.dir ?? tmp();
  const secrets = o.secrets ?? { 'git-token': TOKEN };
  const h = await GitHome.open({
    dir,
    git,
    secret: async (name) => secrets[name],
    secretNames: async () => Object.keys(secrets),
    allowed: (url) => !url.includes('forbidden.example'),
    ...(o.local === false ? {} : { allowLocal: true }),
    audit: async (kind, _actor, _subject, detail) => {
      audited.push({ kind, detail });
    },
  });
  return { h, dir, audited };
}

describe('the address of a repository', () => {
  it('is https or ssh', () => {
    expect(checkHomeUrl(' https://git.acme.example/acme/home.git ')).toBe(
      'https://git.acme.example/acme/home.git',
    );
    expect(checkHomeUrl('git@github.com:acme/home.git')).toBe('git@github.com:acme/home.git');
    expect(checkHomeUrl('ssh://git@git.acme.example/acme/home.git')).toMatch(/^ssh:/);
    for (const bad of ['', 'home', 'http://git.acme.example/x.git', 'ftp://x/y', '/srv/git/home'])
      expect(() => checkHomeUrl(bad), bad).toThrow();
    // A repository on this machine could be another organisation's: only a test may name one.
    expect(() => checkHomeUrl('file:///srv/git/home.git')).toThrow(/https or ssh/);
    expect(checkHomeUrl('file:///srv/git/home.git', { allowLocal: true })).toMatch(/^file:/);
  });

  it('never holds a user name, a token or a query', () => {
    expect(() => checkHomeUrl(`https://ann:${TOKEN}@git.acme.example/acme/home.git`)).toThrow(
      /holds a user name or a token.*name that secret here/,
    );
    expect(() => checkHomeUrl(`https://${TOKEN}@git.acme.example/acme/home.git`)).toThrow(
      /holds a user name or a token/,
    );
    expect(() => checkHomeUrl('https://git.acme.example/acme/home.git?token=x')).toThrow(/"\?"/);
    // The refusal does not repeat what it refused.
    try {
      checkHomeUrl(`https://ann:${TOKEN}@git.acme.example/acme/home.git`);
    } catch (e) {
      expect((e as Error).message).not.toContain(TOKEN);
    }
  });
});

describe('a credential', () => {
  it('is given to git for one command and one address, and is in no argument', () => {
    const env = credentialEnv('https://git.acme.example/acme/home.git', TOKEN);
    expect(env['GIT_CONFIG_KEY_0']).toBe('http.https://git.acme.example/acme/home.git.extraHeader');
    expect(env['GIT_CONFIG_VALUE_0']).toBe(
      `Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`,
    );
    // A value with a colon is a user name and a password as they are.
    expect(credentialEnv('https://x.example/r.git', 'ann:pw')['GIT_CONFIG_VALUE_0']).toBe(
      `Authorization: Basic ${Buffer.from('ann:pw').toString('base64')}`,
    );
  });

  it('is taken out of anything that is shown or recorded, in every form it takes', () => {
    const header = credentialEnv('https://x.example/r.git', TOKEN)['GIT_CONFIG_VALUE_0']!;
    const text = `fatal: unable to access 'https://ann:${TOKEN}@x.example/r.git': ${TOKEN} ${header}`;
    const safe = scrub(text, [TOKEN]);
    expect(safe).not.toContain(TOKEN);
    expect(safe).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString('base64'));
    expect(safe).toContain('https://x.example/r.git');
  });
});

describe('the settings of the git home', () => {
  it('names repositories, the first being the default, and keeps the name of a secret and never its value', async () => {
    const { h, dir, audited } = await home();
    expect(await h.list()).toEqual([]);
    expect(h.configured).toBe(false);
    const main = await h.set(
      'main',
      { url: 'https://git.acme.example/acme/home.git', credential: 'git-token' },
      ann.actor,
    );
    expect(main).toEqual({
      name: 'main',
      url: 'https://git.acme.example/acme/home.git',
      branch: 'main',
      credential: 'git-token',
      default: true,
      push: { state: 'empty', ahead: 0 },
      updatedBy: 'u_ann',
      updatedAt: expect.any(String),
    });
    const other = await h.set(
      'legal',
      { url: 'git@github.com:acme/legal.git', branch: 'krama' },
      ann.actor,
    );
    expect(other).toMatchObject({ default: false, branch: 'krama' });
    expect(
      (await h.set('legal', { url: 'git@github.com:acme/legal.git', default: true }, ann.actor))
        .default,
    ).toBe(true);
    expect((await h.list()).map((r) => [r.name, r.default])).toEqual([
      ['legal', true],
      ['main', false],
    ]);
    // Read again from the file: the same, and neither the file nor the record holds the value.
    const again = await GitHome.open({ dir, git, secret: async () => undefined });
    expect((await again.list()).map((r) => r.name)).toEqual(['legal', 'main']);
    const file = readFileSync(join(dir, 'home.json'), 'utf8');
    expect(file).toContain('"credential": "git-token"');
    expect(file + JSON.stringify(audited)).not.toContain(TOKEN);
    expect(audited.map((a) => a.kind)).toEqual([
      'git_home.repository_set',
      'git_home.repository_set',
      'git_home.repository_set',
    ]);
    expect(audited[0]!.detail).toEqual({
      url: 'https://git.acme.example/acme/home.git',
      branch: 'main',
      default: true,
      credential: 'git-token',
    });
    await h.remove('legal', ann.actor);
    expect((await h.list()).map((r) => [r.name, r.default])).toEqual([['main', true]]);
    await expect(h.remove('legal', ann.actor)).rejects.toThrow(/no repository called legal/);
  });

  it('refuses what could not work or could leak, in words a person can act on', async () => {
    const { h } = await home({ local: false });
    const set = (name: string, req: Parameters<GitHome['set']>[1]) => h.set(name, req, ann.actor);
    await expect(set('Main', { url: 'https://x.example/r.git' })).rejects.toThrow(/lowercase/);
    await expect(set('main', { url: 'file:///srv/home.git' })).rejects.toThrow(/https or ssh/);
    await expect(set('main', { url: `https://ann:${TOKEN}@x.example/r.git` })).rejects.toThrow(
      /Take it out of the address/,
    );
    await expect(set('main', { url: 'https://forbidden.example/r.git' })).rejects.toThrow(
      /not in this instance's list of allowed sources/,
    );
    await expect(
      set('main', { url: 'https://x.example/r.git', credential: 'no-such-secret' }),
    ).rejects.toThrow(/no secret called no-such-secret.*Credentials/);
    await expect(
      set('main', { url: 'git@x.example:acme/r.git', credential: 'git-token' }),
    ).rejects.toThrow(/ssh address uses the key of the machine/);
    await set('main', { url: 'https://x.example/acme/r.git' });
    await expect(set('second', { url: 'https://X.example/acme/r' })).rejects.toThrow(
      /already here under the name main/,
    );
    expect(await h.list()).toHaveLength(1);
    // Writing with no repository named is said, not guessed.
    const empty = (await home()).h;
    await expect(
      empty.write(
        {
          dir: 'agents/x/a2a-claude',
          files: [{ path: 'config.json', content: '{}' }],
          message: 'x',
        },
        ann,
      ),
    ).rejects.toThrow(/no git home yet.*Settings/);
  });

  it('keeps each organisation`s repositories in its own directory', async () => {
    const a = await home();
    const b = await home();
    await a.h.set('main', { url: 'https://x.example/a.git' }, ann.actor);
    expect(await b.h.list()).toEqual([]);
    expect(b.h.cloneOf('https://x.example/a.git')).toBeUndefined();
    expect(existsSync(join(b.dir, 'home.json'))).toBe(false);
  });
});

// ---- Over real git -------------------------------------------------------------------------------------------------------

const config = (name: string, text: string) =>
  JSON.stringify(
    { agentCard: { name, description: text }, claude: { systemPromptAppend: text } },
    null,
    2,
  );

/** A bare repository on this machine standing in for the remote, at a `file://` address. */
async function remote(): Promise<{
  path: string;
  url: string;
  log(): Promise<string[]>;
  files(): Promise<string[]>;
}> {
  const path = join(tmp(), 'remote.git');
  mkdirSync(path, { recursive: true });
  await git.run(['init', '-q', '--bare', '-b', 'main', path]);
  return {
    path,
    url: pathToFileURL(path).href,
    log: async () =>
      (await git.text(['log', '--format=%H', 'main'], { cwd: path }).catch(() => ''))
        .split('\n')
        .filter(Boolean),
    files: async () =>
      (await git.text(['ls-tree', '-r', '--name-only', 'main'], { cwd: path }).catch(() => ''))
        .split('\n')
        .filter(Boolean),
  };
}

describe.skipIf(!hasGit || !slow)('the git home over real git', () => {
  it('commits one directory, then pushes as a step with a state', async () => {
    const r = await remote();
    const { h, audited } = await home();
    await h.set('main', { url: r.url }, ann.actor);
    const agent = homeAgentDir('fact-checker', 'a2a-claude');
    const first = await h.write(
      {
        dir: agent,
        files: [
          { path: 'config.json', content: config('fact-checker', 'Checks facts.') },
          { path: 'skills/sources/SKILL.md', content: '# Sources\n' },
        ],
        message: 'Make fact-checker independent',
      },
      ann,
    );
    expect(first).toMatchObject({ repository: 'main', dir: agent, committed: true });
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
    // Committed here, by the person; the remote has nothing yet.
    expect((await h.get('main')).push).toMatchObject({
      state: 'committed_not_pushed',
      ahead: 1,
      head: first.sha,
    });
    expect(await r.log()).toEqual([]);
    const clone = h.cloneOf(r.url)!;
    expect(await git.text(['log', '-1', '--format=%an <%ae>|%s'], { cwd: clone })).toBe(
      'Ann Author <ann@example.com>|Make fact-checker independent',
    );

    const pushed = await h.push('main', ann);
    expect(pushed.push).toMatchObject({ state: 'pushed', ahead: 0, head: first.sha });
    expect(pushed.push.pushedAt).toBeDefined();
    expect(await r.log()).toEqual([first.sha]);

    // A pack is another directory of the same repository: its commit holds its own files and nothing of the agent's.
    const pack = await h.write(
      {
        dir: homePackDir('newsroom'),
        files: [{ path: 'krama-pack.yaml', content: 'name: newsroom\n' }],
        message: 'Start newsroom',
      },
      bob,
    );
    expect(
      (await git.text(['show', '--name-only', '--format=', pack.sha], { cwd: clone })).split('\n'),
    ).toEqual(['packs/newsroom/krama-pack.yaml']);
    // Writing the agent again changes only what differs in its directory, and leaves the pack alone.
    const second = await h.write(
      {
        dir: agent,
        files: [{ path: 'config.json', content: config('fact-checker', 'Checks facts twice.') }],
        message: 'Update fact-checker',
      },
      ann,
    );
    expect(
      (await git.text(['show', '--name-status', '--format=', second.sha], { cwd: clone }))
        .split('\n')
        .sort(),
    ).toEqual([`D\t${agent}/skills/sources/SKILL.md`, `M\t${agent}/config.json`]);
    expect((await h.get('main')).push).toMatchObject({ state: 'committed_not_pushed', ahead: 2 });
    // The same content again makes no commit: the answer is the commit that already holds it.
    const again = await h.write(
      {
        dir: agent,
        files: [{ path: 'config.json', content: config('fact-checker', 'Checks facts twice.') }],
        message: 'Update fact-checker',
      },
      ann,
    );
    expect(again).toMatchObject({ sha: second.sha, committed: false });
    await h.push('main', bob);
    expect(await r.files()).toEqual([`${agent}/config.json`, 'packs/newsroom/krama-pack.yaml']);
    // Each commit names its directory's newest state: the agent is listed at the commit that last changed it.
    expect(await h.agents()).toEqual([
      expect.objectContaining({
        repository: 'main',
        dir: agent,
        sha: second.sha,
        name: 'fact-checker',
        backend: 'a2a-claude',
      }),
    ]);
    expect(audited.map((a) => a.kind)).toEqual([
      'git_home.repository_set',
      'git_home.committed',
      'git_home.pushed',
      'git_home.committed',
      'git_home.committed',
      'git_home.pushed',
    ]);
  }, 120_000);

  it('keeps the commit when the push fails, says why, and can be tried again', async () => {
    const r = await remote();
    const audited: Audited[] = [];
    const { h, dir } = await home({ audited });
    await h.set('main', { url: r.url, credential: 'git-token' }, ann.actor);
    // The remote is gone (moved away) when the commit is made.
    renameSync(r.path, `${r.path}.away`);
    const made = await h.write(
      {
        dir: homeAgentDir('writer', 'a2a-claude'),
        files: [{ path: 'config.json', content: config('writer', 'Writes.') }],
        message: 'Make writer independent',
      },
      ann,
    );
    expect(made.committed).toBe(true);
    const failed = await h.push('main', ann);
    expect(failed.push).toMatchObject({ state: 'push_failed', ahead: 1, head: made.sha });
    expect(failed.push.reason).toMatch(/not found at that address|cannot be reached|did not work/);
    // The commit is where it was, and can be read.
    const clone = h.cloneOf(r.url)!;
    expect(await git.text(['rev-parse', 'HEAD'], { cwd: clone })).toBe(made.sha);
    // Opened again (the server restarted): it still says so.
    const reopened = await GitHome.open({
      dir,
      git,
      allowLocal: true,
      secret: async () => TOKEN,
    });
    expect((await reopened.get('main')).push).toMatchObject({
      state: 'push_failed',
      ahead: 1,
      reason: failed.push.reason,
    });
    // Refused to be removed while it holds what was not pushed.
    await expect(h.remove('main', ann.actor)).rejects.toThrow(/not pushed\. Push first/);
    // The remote is back: the same push works, and nothing was lost on the way.
    renameSync(`${r.path}.away`, r.path);
    const retried = await h.push('main', ann);
    expect(retried.push).toMatchObject({ state: 'pushed', ahead: 0, head: made.sha });
    expect(retried.push.reason).toBeUndefined();
    expect(await r.log()).toEqual([made.sha]);
    expect(audited.map((a) => a.kind)).toEqual([
      'git_home.repository_set',
      'git_home.committed',
      'git_home.push_failed',
      'git_home.pushed',
    ]);
    // The credential was used and is nowhere: not in the settings, the record, the answers or git's own config.
    const everything =
      readFileSync(join(dir, 'home.json'), 'utf8') +
      JSON.stringify(audited) +
      JSON.stringify([failed, retried]) +
      readFileSync(join(clone, '.git', 'config'), 'utf8');
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString('base64'));
  }, 120_000);

  it('says so when the secret a repository is pushed with is missing', async () => {
    const r = await remote();
    const secrets: Record<string, string> = { 'git-token': TOKEN };
    const { h } = await home({ secrets });
    await h.set('main', { url: r.url, credential: 'git-token' }, ann.actor);
    delete secrets['git-token'];
    await h.write(
      {
        dir: homeAgentDir('writer', 'a2a-claude'),
        files: [{ path: 'config.json', content: config('writer', 'Writes.') }],
        message: 'Make writer independent',
      },
      ann,
    );
    const state = await h.push('main', ann);
    expect(state.push.state).toBe('push_failed');
    expect(state.push.reason).toMatch(/secret git-token .* was not found/);
  }, 60_000);

  it('never overwrites what someone else pushed, and never changes a commit a pack pinned', async () => {
    const r = await remote();
    // Two instances (or two organisations' servers) writing to one shared repository.
    const one = await home();
    const two = await home();
    await one.h.set('main', { url: r.url }, ann.actor);
    await two.h.set('main', { url: r.url }, bob.actor);
    const write = (h: GitHome, name: string, text: string, by = ann) =>
      h.write(
        {
          dir: homeAgentDir(name, 'a2a-claude'),
          files: [{ path: 'config.json', content: config(name, text) }],
          message: `Keep ${name}`,
        },
        by,
      );
    // Both commit before either pushes.
    const a = await write(one.h, 'editor', 'Edits.');
    const b = await write(two.h, 'translator', 'Translates.', bob);
    expect((await one.h.push('main', ann)).push.state).toBe('pushed');
    // The second push meets a remote that moved: it brings that in and pushes, forcing nothing.
    const joined = await two.h.push('main', bob);
    expect(joined.push.state).toBe('pushed');
    expect(await r.files()).toEqual([
      'agents/editor/a2a-claude/config.json',
      'agents/translator/a2a-claude/config.json',
    ]);
    // Both commits are in the remote's history under the ids the packs pinned.
    const history = await r.log();
    expect(history).toContain(a.sha);
    expect(history).toContain(b.sha);
    // The first instance sees the other's agent the next time it writes.
    await write(one.h, 'editor', 'Edits carefully.');
    expect((await one.h.agents()).map((x) => x.name).sort()).toEqual(['editor', 'translator']);
    await one.h.push('main', ann);

    // Two people changed the same agent before either pushed: the later push is refused in words, and neither side is
    // overwritten.
    await write(one.h, 'editor', 'Edits with great care.');
    const mine = await write(two.h, 'editor', 'Edits in another way.', bob);
    expect((await one.h.push('main', ann)).push.state).toBe('pushed');
    const before = await r.log();
    const clash = await two.h.push('main', bob);
    expect(clash.push.state).toBe('push_failed');
    expect(clash.push.reason).toMatch(/same files.*Nothing was overwritten/);
    expect(await r.log()).toEqual(before);
    expect(await git.text(['rev-parse', 'HEAD'], { cwd: two.h.cloneOf(r.url)! })).toBe(mine.sha);
    // And the clone is left clean, ready for the next write.
    expect(await git.text(['status', '--porcelain'], { cwd: two.h.cloneOf(r.url)! })).toBe('');
  }, 180_000);

  it('refuses to commit a credential, and a path outside its directory', async () => {
    const r = await remote();
    const { h } = await home();
    await h.set('main', { url: r.url }, ann.actor);
    const dir = homeAgentDir('leaky', 'a2a-claude');
    await expect(
      h.write(
        {
          dir,
          files: [{ path: 'config.json', content: `{"token":"ghp_${'a'.repeat(36)}"}` }],
          message: 'x',
        },
        ann,
      ),
    ).rejects.toThrow(/looks like a credential, so nothing was committed: config\.json/);
    for (const path of ['../other/config.json', '/etc/passwd', '.git/config', 'a/../../x'])
      await expect(
        h.write({ dir, files: [{ path, content: '{}' }], message: 'x' }, ann),
        path,
      ).rejects.toThrow(/not a path inside/);
    for (const bad of ['agents', 'elsewhere/x', 'agents/../x', 'agents/.git/x'])
      await expect(
        h.write({ dir: bad, files: [{ path: 'config.json', content: '{}' }], message: 'x' }, ann),
        bad,
      ).rejects.toThrow(/not a directory of the git home/);
    expect((await h.get('main')).push.state).toBe('empty');
  }, 60_000);

  it('lets what was committed be read by its commit before it is pushed, with no network', async () => {
    const r = await remote();
    const { h } = await home();
    await h.set('main', { url: r.url }, ann.actor);
    const dir = homeAgentDir('reviewer', 'a2a-claude');
    const made = await h.write(
      {
        dir,
        files: [{ path: 'config.json', content: config('reviewer', 'Reviews.') }],
        message: 'Keep reviewer',
      },
      ann,
    );
    // The remote has nothing, and is not even there.
    renameSync(r.path, `${r.path}.away`);
    const sources = await Sources.open({ root: tmp(), git, origin: (url) => h.cloneOf(url) });
    const at = await sources.at({ url: r.url, path: dir }, made.sha);
    expect(JSON.parse(readFileSync(join(at, 'config.json'), 'utf8'))).toMatchObject({
      agentCard: { name: 'reviewer' },
    });
    const peeked = await sources.peek({ url: r.url, ref: made.sha, path: dir });
    expect(peeked.sha).toBe(made.sha);
    // Any other remote is still fetched from where it is.
    await expect(
      sources.peek({ url: pathToFileURL(join(tmp(), 'nothing.git')).href, ref: 'main', path: '' }),
    ).rejects.toThrow();
  }, 60_000);
});
