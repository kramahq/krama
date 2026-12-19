/**
 * The git home and the installed sources over real transports (issue #64): an https remote that requires a credential
 * (`git http-backend` behind an https server on this machine) and an ssh remote (a throwaway sshd), with no account
 * anywhere. What is proved: the credential reaches the remote in the form each git host documents, a wrong or missing one
 * fails at once and without a prompt, a push never forces and joins what the remote has (another push in between,
 * unrelated history), a large file goes, a slow remote stops at the deadline and the next push works, an unknown ssh host
 * is refused, and a signed commit and tag pass `requireSigned`. After each run the credential is looked for everywhere it
 * must not be: the clone's `.git`, the settings file, the record, the answers, git's own trace and every argument given
 * to git.
 *
 * Without the network (the default set): how a credential is turned into what git is given, and taken out of text.
 * Over real transports: with KRAMA_SLOW_TESTS=1, as CI and releases run them.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Git, Repo, Sources, type Person, type RunOptions } from '@kramahq/git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHome, credentialEnv, homeAgentDir, scrub } from '../src/git-home/service.js';
import {
  bareRepo,
  basic,
  fixtureDir,
  gitOut,
  sshUnavailable,
  startHttpsRemote,
  startSshRemote,
  testCertificate,
  type Authorise,
  type HttpsRemote,
  type SshRemote,
} from './git-remotes-fixture.js';

const TOKEN = 'tok_5b1e0c3a9d7f42e8b6a1c0d9e8f7a6b5';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('what git is given for a credential', () => {
  it('follows each git host`s documented form', () => {
    const header = (v: string) =>
      credentialEnv('https://h.example/r.git', v, {})['GIT_CONFIG_VALUE_0'];
    // GitHub: a token alone goes as the password of `x-access-token`.
    expect(header(TOKEN)).toBe(`Authorization: Basic ${b64(`x-access-token:${TOKEN}`)}`);
    // GitLab `oauth2:<token>`, Bitbucket `x-token-auth:<token>`, or a user name and a token: as they are.
    expect(header(`oauth2:${TOKEN}`)).toBe(`Authorization: Basic ${b64(`oauth2:${TOKEN}`)}`);
    expect(header(`x-token-auth:${TOKEN}`)).toBe(
      `Authorization: Basic ${b64(`x-token-auth:${TOKEN}`)}`,
    );
    // A bearer token (Azure DevOps with a Microsoft Entra token) is sent as one.
    expect(header(`Bearer ${TOKEN}`)).toBe(`Authorization: Bearer ${TOKEN}`);
    expect(header(`bearer  ${TOKEN}`)).toBe(`Authorization: Bearer ${TOKEN}`);
  });

  it('keeps configuration the operator already gives git in the environment', () => {
    const env = credentialEnv('https://h.example/r.git', TOKEN, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.proxy',
      GIT_CONFIG_VALUE_0: 'http://proxy.internal:3128',
    });
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_2: 'http.https://h.example/r.git.extraHeader',
      GIT_CONFIG_VALUE_2: expect.stringMatching(/^Authorization: Basic /),
    });
  });

  it('is taken out of text in every form it takes, the password of a pair and a bearer token included', () => {
    const pair = `oauth2:${TOKEN}`;
    const text = `remote: token ${TOKEN} rejected; ${b64(pair)}; Authorization: Bearer abc.def`;
    const safe = scrub(text, [pair]);
    expect(safe).not.toContain(TOKEN);
    expect(safe).not.toContain(b64(pair));
    expect(safe).toContain('Authorization: Bearer ***');
    expect(scrub(`said ${TOKEN}`, [`Bearer ${TOKEN}`])).toBe('said ***');
  });
});

// ---- Over real transports -------------------------------------------------------------------------------------------

const slow = process.env['KRAMA_SLOW_TESTS'] === '1';
const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const noTls = !slow || testCertificate() === null;
const noSsh = slow ? sshUnavailable() : 'not the slow set';
if (slow && noTls) console.warn('git-remotes: https remotes are skipped: openssl is not available');
if (slow && noSsh) console.warn(`git-remotes: ssh remotes are skipped: ${noSsh}`);

const ann = {
  person: { name: 'Ann Author', email: 'ann@example.com' } satisfies Person,
  actor: { type: 'user' as const, id: 'u_ann', name: 'Ann', role: 'admin' },
};

const dirs: string[] = [];
const tmp = (p = 'remotes'): string => {
  const d = fixtureDir(p);
  dirs.push(d);
  return d;
};
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of closers) await c().catch(() => undefined);
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 3 }));
});

/** Git as the machine Krama runs on has it: a global config file of its own, nothing of this machine's. */
class RecordingGit extends Git {
  readonly calls: { args: string[]; env: Record<string, string> }[] = [];
  override run(args: readonly string[], o: RunOptions = {}): Promise<string> {
    this.calls.push({ args: [...args], env: { ...(o.env ?? {}) } });
    return super.run(args, o);
  }
}
function machineGit(o: { config?: string[]; ca?: string; trace?: string } = {}): RecordingGit {
  const file = join(tmp('gitcfg'), 'global.gitconfig');
  writeFileSync(file, (o.config ?? []).join('\n') + '\n');
  return new RecordingGit({
    isolated: true,
    timeoutMs: 30_000,
    env: {
      GIT_CONFIG_GLOBAL: file,
      ...(o.ca ? { GIT_SSL_CAINFO: o.ca } : {}),
      ...(o.trace ? { GIT_TRACE_CURL: o.trace, GIT_TRACE: o.trace } : {}),
    },
  });
}

type Audited = { kind: string; detail: Record<string, unknown> };
async function gitHome(
  git: Git,
  o: { secrets?: Record<string, string>; networkMs?: number } = {},
): Promise<{ h: GitHome; dir: string; audited: Audited[]; masked: string[] }> {
  const dir = tmp('home');
  const audited: Audited[] = [];
  const masked: string[] = [];
  const secrets = o.secrets ?? {};
  const h = await GitHome.open({
    dir,
    git,
    secret: async (name) => secrets[name],
    secretNames: async () => Object.keys(secrets),
    mask: (v) => masked.push(v),
    audit: async (kind, _actor, _subject, detail) => {
      audited.push({ kind, detail });
    },
    ...(o.networkMs ? { networkMs: o.networkMs } : {}),
  });
  return { h, dir, audited, masked };
}

const agent = (name: string, files: Record<string, string | Buffer> = {}) => ({
  dir: homeAgentDir(name, 'a2a-claude'),
  files: [
    {
      path: 'config.json',
      content: JSON.stringify({ agentCard: { name, description: `${name} agent` } }),
    },
    ...Object.entries(files).map(([path, content]) => ({ path, content })),
  ],
  message: `Keep ${name}`,
});

/** Someone else pushes a file straight into the bare repository (as another client of the host would). */
async function pushedElsewhere(
  bare: string,
  path: string,
  content: string,
  o: { unrelated?: boolean } = {},
): Promise<string> {
  const work = tmp('elsewhere');
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'none') };
  const id = ['-c', 'user.name=Eve Elsewhere', '-c', 'user.email=eve@example.com'];
  if (o.unrelated) await gitOut(['init', '-q', '-b', 'main', work], { env });
  else await gitOut(['clone', '-q', bare, work], { env });
  mkdirSync(join(work, ...path.split('/').slice(0, -1)), { recursive: true });
  writeFileSync(join(work, ...path.split('/')), content);
  await gitOut([...id, 'add', '-A'], { cwd: work, env });
  await gitOut([...id, 'commit', '-q', '-m', `Eve keeps ${path}`], { cwd: work, env });
  await gitOut(['push', '-q', ...(o.unrelated ? ['--force'] : []), bare, 'HEAD:refs/heads/main'], {
    cwd: work,
    env,
  });
  return (await gitOut(['rev-parse', 'HEAD'], { cwd: work, env })).trim();
}

const remoteLog = async (bare: string) =>
  (await gitOut(['log', '--format=%H', 'main'], { cwd: bare }).catch(() => ''))
    .split('\n')
    .filter(Boolean);
const remoteFiles = async (bare: string) =>
  (await gitOut(['ls-tree', '-r', '--name-only', 'main'], { cwd: bare }).catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .sort();

/** Every file under a directory, as bytes read as text. */
function everyFile(dir: string): string {
  let out = '';
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    out += s.isDirectory() ? everyFile(p) : readFileSync(p).toString('latin1');
  }
  return out;
}

/** The credential, in any form git or Krama could have written it, is in none of these. */
function expectNoCredential(where: Record<string, string>, value: string): void {
  const forms = [
    TOKEN,
    b64(value.includes(':') ? value : `x-access-token:${value}`),
    b64(`x-access-token:${TOKEN}`),
  ];
  for (const [name, text] of Object.entries(where))
    for (const f of forms) expect(text.includes(f), `${name} holds the credential`).toBe(false);
}

/** Every argument git was given, and which calls carried the credential in their environment. */
function expectArgsClean(git: RecordingGit): void {
  for (const c of git.calls) {
    expect(c.args.join(' ')).not.toContain(TOKEN);
    const withHeader = Object.entries(c.env).some(([, v]) => /^Authorization:/.test(v));
    // Only commands that talk to the remote are given the header.
    if (withHeader) expect(['fetch', 'push']).toContain(c.args[0]);
  }
}

describe.skipIf(!slow || !hasGit || noTls)('the git home over https', () => {
  // GitHub takes any user name with a token (x-access-token is documented for app installation tokens); GitLab any
  // non-empty user name with a personal access token, `oauth2` with an OAuth token; Bitbucket `x-token-auth` (access
  // tokens) or `x-bitbucket-api-token-auth` (API tokens); Azure DevOps a bearer Entra token.
  const hosts: { host: string; secret: string; authorise: Authorise; expect: string }[] = [
    {
      host: 'GitHub',
      secret: TOKEN,
      authorise: (h) => (basic(h)?.password === TOKEN && basic(h)?.user ? 'gh' : undefined),
      expect: `Basic ${b64(`x-access-token:${TOKEN}`)}`,
    },
    {
      host: 'GitLab',
      secret: `oauth2:${TOKEN}`,
      authorise: (h) => (basic(h)?.password === TOKEN && basic(h)?.user ? 'gl' : undefined),
      expect: `Basic ${b64(`oauth2:${TOKEN}`)}`,
    },
    {
      host: 'Bitbucket',
      secret: `x-token-auth:${TOKEN}`,
      authorise: (h) =>
        basic(h)?.password === TOKEN &&
        ['x-token-auth', 'x-bitbucket-api-token-auth'].includes(basic(h)!.user)
          ? 'bb'
          : undefined,
      expect: `Basic ${b64(`x-token-auth:${TOKEN}`)}`,
    },
    {
      host: 'a bearer token',
      secret: `Bearer ${TOKEN}`,
      authorise: (h) => (h === `Bearer ${TOKEN}` ? 'az' : undefined),
      expect: `Bearer ${TOKEN}`,
    },
  ];

  for (const c of hosts)
    it(`pushes with the credential in the form ${c.host} expects, and leaves it nowhere`, async () => {
      const root = tmp('https');
      const bare = bareRepo(root, 'home');
      const remote = await startHttpsRemote(root, c.authorise);
      closers.push(() => remote.close());
      const trace = join(tmp('trace'), 'git-trace.log');
      const git = machineGit({ ca: remote.ca, trace });
      const { h, dir, audited, masked } = await gitHome(git, {
        secrets: { 'git-token': c.secret },
      });
      await h.set('main', { url: remote.url('home'), credential: 'git-token' }, ann.actor);
      const made = await h.write(agent('writer'), ann);
      const pushed = await h.push('main', ann);
      expect(pushed.push).toMatchObject({ state: 'pushed', ahead: 0, head: made.sha });
      expect(await remoteLog(bare)).toEqual([made.sha]);
      // Sent from the first request, in the host's form; never a 401 first.
      const authed = remote.requests.filter((r) => r.auth);
      expect(authed.length).toBeGreaterThan(0);
      expect(new Set(authed.map((r) => r.auth))).toEqual(new Set([c.expect]));
      expect(remote.requests.every((r) => r.status !== 401)).toBe(true);
      // Masked wherever text is recorded: the whole value and the secret part of it.
      expect(masked).toContain(c.secret);
      if (c.secret !== TOKEN) expect(masked).toContain(TOKEN);
      const clone = h.cloneOf(remote.url('home'))!;
      expectNoCredential(
        {
          '.git': everyFile(join(clone, '.git')),
          'home.json': readFileSync(join(dir, 'home.json'), 'utf8'),
          audit: JSON.stringify(audited),
          answers: JSON.stringify([made, pushed, await h.list()]),
          // git's own trace redacts the header (GIT_TRACE_REDACT is on by default).
          'git trace': readFileSync(trace, 'latin1'),
        },
        c.secret,
      );
      expect(readFileSync(trace, 'latin1')).toMatch(/Authorization: (Basic|Bearer) <redacted>/);
      expectArgsClean(git);
    });

  it('says a wrong or missing credential at once, keeps the commit, and never asks', async () => {
    const root = tmp('https');
    const bare = bareRepo(root, 'home');
    const remote = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'ann' : undefined,
    );
    closers.push(() => remote.close());
    const git = machineGit({ ca: remote.ca });
    const wrong = 'tok_wrong0000000000000000000000000';
    const { h, audited } = await gitHome(git, { secrets: { 'git-token': wrong } });
    await h.set('main', { url: remote.url('home'), credential: 'git-token' }, ann.actor);
    const made = await h.write(agent('writer'), ann);
    const started = Date.now();
    const failed = await h.push('main', ann);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(failed.push).toMatchObject({ state: 'push_failed', ahead: 1, head: made.sha });
    expect(failed.push.reason).toMatch(/did not accept the credential/);
    expect(failed.push.reason).not.toContain(wrong);
    expect(JSON.stringify(audited)).not.toContain(wrong);
    expect(remote.requests.some((r) => r.status === 401)).toBe(true);
    expect(await remoteLog(bare)).toEqual([]);
    // No credential named at all: the same, in words.
    const none = await gitHome(machineGit({ ca: remote.ca }));
    await none.h.set('main', { url: remote.url('home') }, ann.actor);
    await none.h.write(agent('other'), ann);
    expect((await none.h.push('main', ann)).push.reason).toMatch(
      /did not accept the credential, or none/,
    );
  });

  it('joins a push that landed in between, and history that is unrelated, forcing nothing', async () => {
    const root = tmp('https');
    const bare = bareRepo(root, 'home');
    const remote = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'a' : undefined,
    );
    closers.push(() => remote.close());
    const { h } = await gitHome(machineGit({ ca: remote.ca }), { secrets: { t: TOKEN } });
    await h.set('main', { url: remote.url('home'), credential: 't' }, ann.actor);
    const first = await h.write(agent('editor'), ann);
    expect((await h.push('main', ann)).push.state).toBe('pushed');

    // Someone pushes after Krama fetched and before its push reaches the remote: refused once, joined, sent again.
    const mine = await h.write(agent('editor', { 'notes.md': 'mine\n' }), ann);
    let theirs = '';
    remote.beforeReceive = () => {
      // Synchronous on purpose: it must land before receive-pack starts.
      const work = tmp('race');
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
      const g = (args: string[], cwd?: string) =>
        execFileSync('git', ['-c', 'user.name=Eve', '-c', 'user.email=eve@example.com', ...args], {
          cwd,
          env,
          encoding: 'utf8',
        });
      g(['clone', '-q', bare, work]);
      writeFileSync(join(work, 'README.md'), 'theirs\n');
      g(['add', '-A'], work);
      g(['commit', '-q', '-m', 'Eve in between'], work);
      g(['push', '-q', 'origin', 'HEAD:main'], work);
      theirs = g(['rev-parse', 'HEAD'], work).trim();
    };
    const sentBefore = remote.requests.filter((r) => r.path.endsWith('/git-receive-pack')).length;
    const raced = await h.push('main', ann);
    expect(raced.push.state).toBe('pushed');
    const log = await remoteLog(bare);
    for (const sha of [first.sha, mine.sha, theirs]) expect(log).toContain(sha);
    expect(
      remote.requests.filter((r) => r.path.endsWith('/git-receive-pack')).length - sentBefore,
    ).toBe(2);

    // The remote is replaced by unrelated history (a repository recreated by hand): joined, both kept.
    const unrelated = await pushedElsewhere(
      bare,
      'packs/legacy/krama-pack.yaml',
      'name: legacy\n',
      {
        unrelated: true,
      },
    );
    const after = await h.write(agent('editor', { 'notes.md': 'mine, again\n' }), ann);
    expect((await h.push('main', ann)).push.state).toBe('pushed');
    const joined = await remoteLog(bare);
    expect(joined).toContain(unrelated);
    expect(joined).toContain(after.sha);
    expect(await remoteFiles(bare)).toEqual(
      expect.arrayContaining(['packs/legacy/krama-pack.yaml', 'agents/editor/a2a-claude/notes.md']),
    );
  });

  it('pushes a large file', async () => {
    const root = tmp('https');
    const bare = bareRepo(root, 'home');
    const remote = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'a' : undefined,
    );
    closers.push(() => remote.close());
    const { h } = await gitHome(machineGit({ ca: remote.ca }), { secrets: { t: TOKEN } });
    await h.set('main', { url: remote.url('home'), credential: 't' }, ann.actor);
    const big = randomBytes(24 * 1024 * 1024);
    const made = await h.write(agent('archivist', { 'model.bin': big }), ann);
    const pushed = await h.push('main', ann);
    expect(pushed.push).toMatchObject({ state: 'pushed', head: made.sha });
    const size = await gitOut(['cat-file', '-s', 'main:agents/archivist/a2a-claude/model.bin'], {
      cwd: bare,
    });
    expect(Number(size.trim())).toBe(big.length);
  });

  it('stops a slow remote at the deadline for the whole push, and the next push works', async () => {
    const root = tmp('https');
    const bare = bareRepo(root, 'home');
    const remote = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'a' : undefined,
    );
    closers.push(() => remote.close());
    const { h } = await gitHome(machineGit({ ca: remote.ca }), {
      secrets: { t: TOKEN },
      networkMs: 6000,
    });
    await h.set('main', { url: remote.url('home'), credential: 't' }, ann.actor);
    const made = await h.write(agent('writer'), ann);
    // Each step is well within 6 s; the fetch and the push together are not. The deadline is for the whole push.
    remote.delayFor = (path, query) =>
      /service=git-upload-pack/.test(query) || path.endsWith('/git-receive-pack') ? 3500 : 0;
    let started = Date.now();
    const late = await h.push('main', ann);
    expect(late.push.reason).toMatch(/took too long/);
    expect(Date.now() - started).toBeLessThan(12_000);
    // A remote that does not answer at all stops at the deadline too.
    delete remote.delayFor;
    remote.delayMs = 30_000;
    started = Date.now();
    const failed = await h.push('main', ann);
    expect(failed.push).toMatchObject({ state: 'push_failed', ahead: 1 });
    expect(failed.push.reason).toMatch(/took too long/);
    expect(Date.now() - started).toBeLessThan(12_000);
    remote.delayMs = 0;
    const retried = await h.push('main', ann);
    expect(retried.push).toMatchObject({ state: 'pushed', head: made.sha });
    expect(await remoteLog(bare)).toEqual([made.sha]);
  });

  it('says a remote that cannot be reached, quickly', async () => {
    const root = tmp('https');
    bareRepo(root, 'home');
    const remote = await startHttpsRemote(root, () => 'a');
    const url = remote.url('home');
    await remote.close();
    const { h } = await gitHome(machineGit({ ca: testCertificate()!.file }), {
      secrets: { t: TOKEN },
    });
    await h.set('main', { url, credential: 't' }, ann.actor);
    await h.write(agent('writer'), ann);
    const started = Date.now();
    const failed = await h.push('main', ann);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(failed.push.state).toBe('push_failed');
    expect(failed.push.reason).toMatch(/cannot be reached|did not work/);
  });

  it('does not send the credential on to another host the remote redirects to', async () => {
    const root = tmp('https');
    bareRepo(root, 'home');
    const elsewhere = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'a' : undefined,
    );
    const first = await startHttpsRemote(root, () => 'a');
    closers.push(
      () => elsewhere.close(),
      () => first.close(),
    );
    // Another port of 127.0.0.1 is another origin to curl, as another host name is.
    first.redirectTo = elsewhere.url('home').replace(/\/home\.git$/, '');
    const { h } = await gitHome(machineGit({ ca: first.ca }), { secrets: { t: TOKEN } });
    await h.set('main', { url: first.url('home'), credential: 't' }, ann.actor);
    await h.write(agent('writer'), ann);
    const state = await h.push('main', ann);
    expect(first.requests.length).toBeGreaterThan(0);
    expect(elsewhere.requests.every((r) => !r.auth)).toBe(true);
    expect(state.push.state).toBe('push_failed');
  });
});

describe.skipIf(!slow || !hasGit || noTls)(
  'installed sources and an authored push over https, with the person`s own credential helper',
  () => {
    let remote: HttpsRemote;
    let root: string;
    let helperGit: Git;
    beforeAll(async () => {
      root = tmp('https');
      remote = await startHttpsRemote(root, (h) =>
        basic(h)?.user === 'ann' && basic(h)?.password === TOKEN ? 'ann' : undefined,
      );
      closers.push(() => remote.close());
      const store = join(tmp('cred'), 'credentials');
      const u = new URL(remote.url('x'));
      writeFileSync(store, `https://ann:${TOKEN}@${u.host}\n`);
      helperGit = machineGit({
        ca: remote.ca,
        config: ['[credential]', `\thelper = store --file=${store.replace(/\\/g, '/')}`],
      });
    });

    it('pins, updates and refuses a moved tag, and a person without a credential fails without a prompt', async () => {
      const bare = bareRepo(root, 'pack');
      const one = await pushedElsewhere(bare, 'agents/a/config.json', '{"v":1}');
      await gitOut(['tag', 'v1', one], { cwd: bare });
      const sources = await Sources.open({ root: tmp('sources'), git: helperGit });
      const src = { url: remote.url('pack'), ref: 'main', path: 'agents/a' };
      const pinned = await sources.resolve(src);
      expect(pinned.entry.sha).toBe(one);
      const two = await pushedElsewhere(bare, 'agents/a/config.json', '{"v":2}');
      expect((await sources.resolve(src, { update: true })).entry.sha).toBe(two);
      expect((await sources.resolve({ ...src, ref: 'v1' })).entry.sha).toBe(one);
      await gitOut(['tag', '-f', 'v1', two], { cwd: bare });
      await expect(sources.resolve({ ...src, ref: 'v1' }, { update: true })).rejects.toThrow(
        /tag v1 .* now points at/,
      );
      // No helper, no credential: git does not ask (GIT_TERMINAL_PROMPT=0), it fails at once.
      const bare2 = await Sources.open({
        root: tmp('sources'),
        git: machineGit({ ca: remote.ca }),
      });
      const started = Date.now();
      await expect(bare2.resolve(src)).rejects.toMatchObject({ code: 'auth_failed' });
      expect(Date.now() - started).toBeLessThan(20_000);
    });

    it('pushes an authored repository, and never forces a branch that diverged', async () => {
      const bare = bareRepo(root, 'authored');
      const repo = await Repo.init(join(tmp('authored'), 'repo'), ann.person, { git: helperGit });
      await repo.setRemote(remote.url('authored'));
      const draft = await repo.createDraft('first', ann.person);
      writeFileSync(join(draft.dir, 'a.txt'), 'a\n');
      await draft.save(ann.person);
      const first = await repo.push(ann.person);
      expect(first.pushed).toEqual(expect.arrayContaining(['main', 'draft/first']));
      expect(first.rejected).toEqual([]);
      // Someone else moved main on the remote: main is refused, with git's reason, and the rest still goes.
      await pushedElsewhere(bare, 'b.txt', 'b\n');
      writeFileSync(join(draft.dir, 'a.txt'), 'a2\n');
      await draft.save(ann.person);
      await repo.createRevision('draft/first', ann.person);
      await repo.promote(1, ann.person);
      const second = await repo.push(ann.person);
      expect(second.rejected.map((r) => r.ref)).toEqual(['main']);
      expect(second.pushed).toEqual(expect.arrayContaining(['draft/first', 'rev/1']));
      // The remote's main is what the other person pushed, untouched.
      expect(await remoteFiles(bare)).toEqual(['b.txt']);
    });
  },
);

describe.skipIf(!slow || !hasGit || !!noSsh)('the git home and installed sources over ssh', () => {
  let remote: SshRemote;
  let root: string;
  beforeAll(async () => {
    root = tmp('ssh');
    remote = await startSshRemote(root);
    closers.push(() => remote.close());
  });

  it('pushes with the ssh command the operator configured, and pins a source', async () => {
    const bare = bareRepo(root, 'home');
    const git = machineGit({ config: ['[core]', `\tsshCommand = ${remote.sshCommand()}`] });
    const { h } = await gitHome(git);
    await h.set('main', { url: remote.url('home') }, ann.actor);
    const made = await h.write(agent('writer'), ann);
    const pushed = await h.push('main', ann);
    expect(pushed.push.reason).toBeUndefined();
    expect(pushed.push).toMatchObject({ state: 'pushed', head: made.sha });
    expect(await remoteLog(bare)).toEqual([made.sha]);
    // Krama gave git no ssh command of its own over the operator's.
    expect(git.calls.some((c) => c.env['GIT_SSH_COMMAND'])).toBe(false);

    const sources = await Sources.open({ root: tmp('sources'), git });
    const pinned = await sources.resolve({
      url: remote.url('home'),
      ref: 'main',
      path: 'agents/writer/a2a-claude',
    });
    expect(pinned.entry.sha).toBe(made.sha);
  });

  it('refuses a host whose key is not known, and a key the host does not accept, in words', async () => {
    bareRepo(root, 'strict');
    const unknown = await gitHome(
      machineGit({ config: ['[core]', `\tsshCommand = ${remote.sshCommand({ known: false })}`] }),
    );
    await unknown.h.set('main', { url: remote.url('strict') }, ann.actor);
    await unknown.h.write(agent('writer'), ann);
    const refused = await unknown.h.push('main', ann);
    expect(refused.push.state).toBe('push_failed');
    expect(refused.push.reason).toMatch(/host key .* not known/);

    const stranger = remote
      .sshCommand()
      .replace(/-i \S+/, `-i ${remote.strangerKey.replace(/\\/g, '/')}`);
    const denied = await gitHome(machineGit({ config: ['[core]', `\tsshCommand = ${stranger}`] }));
    await denied.h.set('main', { url: remote.url('strict') }, ann.actor);
    await denied.h.write(agent('writer'), ann);
    const no = await denied.h.push('main', ann);
    expect(no.push.state).toBe('push_failed');
    expect(no.push.reason).toMatch(/did not accept the credential/);
  });
});

describe.skipIf(!slow || !hasGit || !!noSsh || noTls)('a signed source', () => {
  it('passes requireSigned when its commit and its tag are signed by a key the person trusts', async () => {
    const root = tmp('https');
    const bare = bareRepo(root, 'signed');
    const remote = await startHttpsRemote(root, (h) =>
      basic(h)?.password === TOKEN ? 'a' : undefined,
    );
    closers.push(() => remote.close());
    const keys = tmp('signing');
    const key = join(keys, 'signing_key');
    execFileSync(sshKeygen(), ['-q', '-t', 'ed25519', '-N', '', '-C', 'signer', '-f', key]);
    if (process.platform === 'win32')
      execFileSync('icacls', [key, '/inheritance:r', '/grant:r', `${process.env['USERNAME']}:F`]);
    else execFileSync('chmod', ['600', key]);
    const allowed = join(keys, 'allowed_signers');
    writeFileSync(allowed, `signer@example.com ${readFileSync(`${key}.pub`, 'utf8')}`);
    const fwd = (p: string) => p.replace(/\\/g, '/');

    // The author signs a commit and a tag with an ssh key and pushes them.
    const work = tmp('signer');
    const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'none') };
    const sign = [
      '-c',
      'user.name=Sam Signer',
      '-c',
      'user.email=signer@example.com',
      '-c',
      'gpg.format=ssh',
      '-c',
      `user.signingkey=${fwd(key)}`,
    ];
    await gitOut(['clone', '-q', bare, work], { env });
    writeFileSync(join(work, 'agents.md'), 'signed\n');
    await gitOut([...sign, 'add', '-A'], { cwd: work, env });
    await gitOut([...sign, 'commit', '-q', '-S', '-m', 'Signed'], { cwd: work, env });
    await gitOut([...sign, 'tag', '-s', '-m', 'v1', 'v1'], { cwd: work, env });
    writeFileSync(join(work, 'agents.md'), 'not signed\n');
    await gitOut([...sign, 'commit', '-q', '-a', '--no-gpg-sign', '-m', 'Unsigned'], {
      cwd: work,
      env,
    });
    await gitOut(
      ['push', '-q', 'origin', 'HEAD~1:refs/heads/main', 'HEAD:refs/heads/unsigned', 'v1'],
      {
        cwd: work,
        env,
      },
    );

    // The person installing trusts that key.
    const store = join(tmp('cred'), 'credentials');
    writeFileSync(store, `https://a:${TOKEN}@${new URL(remote.url('x')).host}\n`);
    const git = machineGit({
      ca: remote.ca,
      config: [
        '[credential]',
        `\thelper = store --file=${fwd(store)}`,
        '[gpg]',
        '\tformat = ssh',
        '[gpg "ssh"]',
        `\tallowedSignersFile = ${fwd(allowed)}`,
      ],
    });
    const sources = await Sources.open({
      root: tmp('sources'),
      git,
      requireSigned: true,
    });
    const src = { url: remote.url('signed'), path: '' };
    const byBranch = await sources.resolve({ ...src, ref: 'main' });
    expect(byBranch.entry).toMatchObject({ refKind: 'branch', verified: true });
    const byTag = await sources.resolve({ ...src, ref: 'v1' });
    expect(byTag.entry).toMatchObject({ refKind: 'tag', verified: true, sha: byBranch.entry.sha });
    await expect(sources.resolve({ ...src, ref: 'unsigned' })).rejects.toThrow(/is not signed/);
  });
});

function sshKeygen(): string {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'ssh-keygen';
    const exec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    return join(exec, '..', '..', '..', 'usr', 'bin', 'ssh-keygen.exe');
  }
  return 'ssh-keygen';
}
