/**
 * Repositories whose copy that counts is in object storage, on two servers that share a database and an object store and
 * no disk, with real git.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OrgId } from '@kramahq/contract';
import { DocumentConflictError } from '@kramahq/engine';
import { Repo } from '@kramahq/git';
import { MemoryObjectStorage } from '@kramahq/object-store';
import { openPglite, type OpenedStore } from '@kramahq/store';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DOCUMENTS } from '../src/documents.js';
import { GitHome, type GitHomeSettings } from '../src/git-home/service.js';
import { LeaseLocks, type OrgLocks } from '../src/org-locks.js';
import { KeptRepositories, type OwnRepository } from '../src/repositories.js';
import { admin, cleanup, git, hasGit, remote, tmp } from './agent-pool-fixture.js';

const ORG = 'org_reposAa' as OrgId;
const ann = { name: 'Ann', email: 'ann@example.com' };

let db: OpenedStore;
let storage: MemoryObjectStorage;
let n = 0;
let name: string;
beforeAll(async () => {
  db = await openPglite();
}, 60_000);
beforeEach(() => {
  storage = new MemoryObjectStorage();
  name = `pack-${++n}`;
});
afterAll(async () => {
  await db?.close();
  cleanup();
});

const server = (o: { locks?: OrgLocks; graceMs?: number } = {}) => {
  const home = tmp();
  const repositories = new KeptRepositories({
    orgId: ORG,
    storage,
    documents: db.documents,
    locks: new LeaseLocks(db.orgLeases, { pollMs: 10 }),
    git,
    ...o,
  });
  const own: OwnRepository = {
    kind: 'studio',
    name,
    dir: join(home, name),
    drafts: join(home, `.${name}.drafts`),
  };
  const draft = join(own.drafts!, 'work');
  const save = async (text: string) => {
    const repo = await Repo.open(own.dir, { git });
    writeFileSync(join(draft, 'pack.txt'), text);
    return (await (await repo.draft('work'))!.save(ann, { message: text }))!.sha;
  };
  return {
    repositories,
    own,
    draft,
    save,
    create: () =>
      repositories.change(own, async () => {
        const repo = await Repo.init(own.dir, ann, { git });
        await repo.createDraft('work', ann);
        await repo.setRemote('https://user:sekret-token@example.com/x.git');
        await save('first');
      }),
    change: (text: string) => repositories.change(own, () => save(text)),
    read: async () => {
      await repositories.fresh(own);
      return existsSync(join(draft, 'pack.txt'))
        ? readFileSync(join(draft, 'pack.txt'), 'utf8')
        : undefined;
    },
    head: () => git.text(['rev-parse', 'draft/work'], { cwd: own.dir }),
  };
};

describe.skipIf(!hasGit)('repositories kept in object storage', () => {
  it('are the same on every server: drafts, commits and published versions, and never a credential', async () => {
    const a = server();
    const b = server();
    await a.create();
    expect(await b.read()).toBe('first');
    // B goes on from what A saved, and A from what B did.
    const second = await b.change('second');
    await b.repositories.change(b.own, async () => {
      const repo = await Repo.open(b.own.dir, { git });
      const { revision } = await repo.createRevision('draft/work', ann, { message: 'one' });
      await repo.promote(revision.n, ann);
    });
    expect(await a.read()).toBe('second');
    expect(await a.head()).toBe(second);
    const onA = await Repo.open(a.own.dir, { git });
    expect((await onA.production()).revision).toMatchObject({ n: 1, label: 'one' });
    expect(await a.repositories.names('studio')).toContain(name);
    // The address A pushes to holds a token: it stays in A's own configuration.
    expect(readFileSync(join(b.own.dir, '.git', 'config'), 'utf8')).not.toContain('sekret');
    for (const bytes of storage.objects.values())
      expect(Buffer.from(bytes).includes('sekret')).toBe(false);
    // Nothing changed: nothing is stored again.
    const stored = storage.objects.size;
    await a.repositories.change(a.own, async () => undefined);
    expect(storage.objects.size).toBe(stored);
    // Gone everywhere once it is removed.
    await a.repositories.change(a.own, () => a.repositories.remove(a.own));
    expect(await b.read()).toBeUndefined();
    expect(existsSync(b.own.dir)).toBe(false);
    expect(storage.objects.size).toBe(0);
  }, 120_000);

  it('go back to what was last kept when a change stops half way, on that server and on every other', async () => {
    const a = server();
    await a.create();
    const crash = new Error('the server went away');
    // Committed on disk and not kept.
    await expect(
      a.repositories.change(a.own, async () => {
        await a.save('never kept');
        throw crash;
      }),
    ).rejects.toBe(crash);
    expect(await a.read()).toBe('first');
    // Uploaded, and the server went away before the database said so.
    const put = storage.put.bind(storage);
    storage.put = async (key, body) => {
      await put(key, body);
      throw crash;
    };
    await expect(a.change('uploaded only')).rejects.toBe(crash);
    storage.put = put;
    expect(await a.read()).toBe('first');
    // A new server with an empty disk.
    expect(await server().read()).toBe('first');
    // The same server, whose copy is damaged.
    rmSync(join(a.own.dir, '.git', 'HEAD'));
    rmSync(join(a.own.dir, '.git', 'krama-copy'));
    expect(await a.read()).toBe('first');
    // What nothing points at is removed after a while, and what counts is not.
    const c = server({ graceMs: 1 });
    // An upload never takes longer than half the grace period in real life: here time stands still for it.
    Object.assign((c.repositories as unknown as { o: { now: () => number } }).o, {
      now: () => 4e12,
    });
    await c.change('second');
    await c.repositories.settled();
    expect(storage.objects.size).toBe(2);
    expect(await a.read()).toBe('second');
  }, 120_000);

  it('refuse what a server that lost its turn did, and say when the stored copy is gone', async () => {
    const none: OrgLocks = { run: (_org, _name, work) => work() };
    const a = server({ locks: none });
    const b = server({ locks: none });
    await a.create();
    await b.read();
    // A was thought gone in the middle of its change, and B made one.
    await expect(
      a.repositories.change(a.own, async () => {
        await b.change('by B');
        await a.save('by A');
      }),
    ).rejects.toThrow(DocumentConflictError);
    expect(await a.read()).toBe('by B');
    expect(await b.read()).toBe('by B');
    storage.objects.clear();
    await expect(server().read()).rejects.toThrow(/stored copy of studio\/pack-\d+ is missing/);
  }, 120_000);
});

describe.skipIf(!hasGit || process.env.KRAMA_SLOW_TESTS !== '1')(
  'the git home on two servers',
  () => {
    it('tries a failed push again on one of them only, and counts the tries for both', async () => {
      const r = await remote();
      await r.commit({ 'README.md': 'Shared' });
      const url = pathToFileURL(r.url).href;
      const tries: string[] = [];
      const open = (who: string) =>
        GitHome.open({
          dir: tmp(),
          git,
          settings: db.documents.document<GitHomeSettings>(ORG, DOCUMENTS.gitHome),
          repositories: server().repositories,
          secret: async () => undefined,
          allowLocal: true,
          retry: { delaysMs: [300, 3_600_000] },
          audit: async (_kind, _actor, _subject, detail) => {
            if (detail['automatic']) tries.push(who);
          },
        });
      const a = await open('a');
      await a.set('main', { url }, admin);
      renameSync(r.url, `${r.url}.away`);
      const by = { person: ann, actor: admin };
      const { sha } = await a.write(
        {
          dir: 'agents/x/a2a-claude',
          files: [{ path: 'config.json', content: '{}' }],
          message: 'x',
        },
        by,
      );
      // A server that starts now plans the same try as the one that failed.
      const [, b] = await Promise.all([a.push('main', by), open('b')]);
      await b.settled();
      for (let i = 0; i < 400 && !tries.length; i++) await new Promise((f) => setTimeout(f, 25));
      await new Promise((f) => setTimeout(f, 2000));
      expect(tries).toHaveLength(1);
      for (const h of [a, b]) {
        await h.refresh();
        expect((await h.get('main')).push).toMatchObject({
          state: 'push_failed',
          ahead: 1,
          retry: { attempts: 1, stopped: false },
        });
      }
      // Whichever server is asked pushes it, whoever made the commit.
      renameSync(`${r.url}.away`, r.url);
      expect((await b.push('main', by)).push).toMatchObject({ state: 'pushed', ahead: 0 });
      expect(await git.ok(['merge-base', '--is-ancestor', sha, 'main'], { cwd: r.url })).toBe(true);
      await a.refresh();
      expect((await a.get('main')).push).toMatchObject({ state: 'pushed', ahead: 0 });
      a.close();
      b.close();
    }, 120_000);
  },
);
