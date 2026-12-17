/**
 * The Studio over HTTP, against the real composition: the embedded database, real git repositories on disk, the real
 * pack manager. The whole life of a pack is walked once (make, change, publish, change again, go back), then the rules
 * that must hold: nothing is lost from a hand-written pack, a credential is refused, an organisation sees only its own,
 * and publishing and allowing permissions are not the author's right.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  type OrgId,
  type Principal,
  type StudioChange,
  type StudioChangeResult,
  type StudioDiff,
  type StudioDocument,
  type StudioHistory,
  type StudioPack,
  type StudioPublishPreview,
  type StudioPublishResult,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';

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
const TOKEN = 'test-token-0123456789abcdef';
const ORG_A = 'org_studioAaa' as OrgId;
const ORG_B = 'org_studioBbb' as OrgId;
const person = (
  id: string,
  name: string,
  org: OrgId,
  role: 'author' | 'operator' | 'admin' | 'viewer',
): Principal => ({
  id,
  name,
  memberships: [{ orgId: org, roles: [role] }],
  permissions: [],
});
const people = {
  ann: person('u_ann', 'Ann Admin', ORG_A, 'admin'),
  art: person('u_art', 'Art Author', ORG_A, 'author'),
  oli: person('u_oli', 'Oli Operator', ORG_A, 'operator'),
  vic: person('u_vic', 'Vic Viewer', ORG_A, 'viewer'),
  bea: person('u_bea', 'Bea Admin', ORG_B, 'admin'),
};
type Who = keyof typeof people;

let home: string;
let krama: Krama;
const apps = {} as Record<Who, FastifyInstance>;

const call = async <T>(who: Who, method: string, path: string, body?: unknown) => {
  const res = await apps[who].inject({
    method: method as 'GET',
    url: `${API_BASE_PATH}${path}`,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  const text = res.body;
  return {
    status: res.statusCode,
    body: (text && res.headers['content-type']?.toString().includes('json')
      ? JSON.parse(text)
      : text) as T,
    raw: res.rawPayload,
  };
};
const ok = async <T>(who: Who, method: string, path: string, body?: unknown): Promise<T> => {
  const r = await call<T>(who, method, path, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body).slice(0, 400)}`).toBeLessThan(300);
  return r.body;
};
const change = (who: Who, name: string, changes: StudioChange[], extra: object = {}) =>
  ok<StudioChangeResult>(who, 'POST', `/studio/packs/${name}/changes`, { changes, ...extra });

beforeAll(async () => {
  if (!hasGit) return;
  home = mkdtempSync(join(tmpdir(), 'krama studio '));
  krama = await createKrama({
    home,
    packs: [],
    definitions: [],
    backends: BackendRegistry.withBuiltins(),
    engineVersion: '0.3.0',
    sources: { git: new Git({ isolated: true }) },
    tickMs: 3_600_000,
    inProcessOrgs: [ORG_A, ORG_B],
  });
  await krama.orgs.add({ id: ORG_A, name: 'A', createdAt: '2026-12-16T00:00:00.000Z' });
  await krama.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-16T00:00:01.000Z' });
  const config = loadConfig({ argv: ['--home', home, '--token', TOKEN, '--port', '0'], env: {} });
  for (const [name, principal] of Object.entries(people)) {
    apps[name as Who] = await buildApi({
      krama,
      config,
      validateResponses: true,
      autoStartRuns: false,
      principal,
    });
    await apps[name as Who].ready();
  }
}, 120_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe.skipIf(!hasGit)('the Studio', () => {
  it.runIf(slow)(
    'does not read, write or copy through a link out of a pack, and pushes only to network remotes',
    async () => {
      await ok('art', 'POST', '/studio/packs', { name: 'linked', description: 'Has a link.' });
      const outside = join(home, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'token'), 'server-only');
      const draft = join(home, 'orgs', ORG_A, 'studio', '.linked.drafts', 'work');
      // A junction on Windows (no privilege needed), a directory symlink elsewhere.
      symlinkSync(outside, join(draft, 'out'), 'junction');

      const read = await call('vic', 'GET', '/studio/packs/linked/file?path=out/token');
      expect(read.status).toBe(404);
      expect(JSON.stringify(read.body)).not.toContain('server-only');

      await ok('art', 'POST', '/studio/packs', {
        name: 'unlinked',
        description: 'A copy.',
        from: { kind: 'studio', name: 'linked' },
      });
      expect((await call('vic', 'GET', '/studio/packs/unlinked/file?path=out/token')).status).toBe(
        404,
      );

      for (const url of ['file:///tmp/x.git', outside, '/data/orgs/other/studio/x'])
        expect((await call('oli', 'PUT', '/studio/packs/linked/remote', { url })).status, url).toBe(
          422,
        );
      expect(
        (
          await call('oli', 'PUT', '/studio/packs/linked/remote', {
            url: 'https://example.test/x.git',
          })
        ).status,
      ).toBe(200);
    },
    120_000,
  );

  it.runIf(slow)(
    'takes a pack from nothing to published, changes it, and goes back',
    async () => {
      const made = await ok<StudioPack>('art', 'POST', '/studio/packs', {
        name: 'notes',
        description: 'Writes notes and has them checked.',
      });
      expect(made).toMatchObject({ name: 'notes', packId: 'pack_notes', state: 'new', agents: 1 });

      // Build the team by saying what is meant; the server decides where that goes in the file.
      const built = await change('art', 'notes', [
        {
          op: 'addAgent',
          id: 'writer',
          agent: { kind: 'new', description: 'Writes the notes.' },
          calledBy: [{ agent: 'lead', hint: 'For every draft.' }],
        },
        { op: 'addStop', when: 'After the draft', ask: 'to approve it' },
      ]);
      expect(built.saved?.message).toBe('Add writer, and 1 more');
      expect(built.document.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(built.document.outline.levels).toEqual([['lead'], ['writer']]);
      expect(built.document.outline.stops).toHaveLength(1);
      expect(built.diff.entries.map((e) => e.text)).toContain(
        'writer joins the team, called by lead',
      );

      // The author cannot publish; a person who may, can. Nothing new is asked for, so it is in use at once.
      expect(
        (await call('art', 'POST', '/studio/packs/notes/publish', { note: 'First' })).status,
      ).toBe(403);
      const preview = await ok<StudioPublishPreview>('oli', 'GET', '/studio/packs/notes/publish');
      expect(preview).toMatchObject({
        ready: true,
        permissions: [],
        mayPublish: true,
        mayAllow: false,
      });
      const first = await ok<StudioPublishResult>('oli', 'POST', '/studio/packs/notes/publish', {
        note: 'First version',
      });
      expect(first).toMatchObject({
        inUse: true,
        version: { number: 1, note: 'First version', inUse: true },
        pack: { state: 'published' },
      });
      expect(first.version.by).toMatchObject({ name: 'Oli Operator', kind: 'person' });
      const catalogue = await ok<{ items: { id: string; source: { url: string } }[] }>(
        'vic',
        'GET',
        '/packs',
      );
      expect(catalogue.items.find((p) => p.id === 'pack_notes')?.source.url).toBe(
        'krama-studio://notes',
      );

      // Editing what is in use changes nothing for anyone until it is published.
      await change('art', 'notes', [
        { op: 'setInstructions', agent: 'writer', text: 'Write badly.\n' },
      ]);
      expect((await ok<StudioPack>('vic', 'GET', '/studio/packs/notes')).state).toBe('changed');
      const live = await ok<{
        agents: Record<string, { config: { claude: { systemPromptAppend: string } } }>;
      }>('vic', 'GET', '/packs/pack_notes');
      expect(live.agents['writer']!.config.claude.systemPromptAppend).not.toContain('badly');
      const diff = await ok<StudioDiff>('vic', 'GET', '/studio/packs/notes/diff');
      expect(diff.entries.map((e) => e.text)).toEqual(['The instructions of writer changed']);
      expect(diff.patch).toContain('+          Write badly.');

      const second = await ok<StudioPublishResult>('oli', 'POST', '/studio/packs/notes/publish', {
        note: 'A bad change',
      });
      expect(second.version.number).toBe(2);
      const back = await ok<StudioPublishResult>('oli', 'POST', '/studio/packs/notes/rollback', {
        to: 1,
      });
      expect(back).toMatchObject({
        inUse: true,
        version: { number: 3, restores: 1, note: 'Went back to version 1' },
      });
      const now = await ok<{
        agents: Record<string, { config: { claude: { systemPromptAppend: string } } }>;
      }>('vic', 'GET', '/packs/pack_notes');
      expect(now.agents['writer']!.config.claude.systemPromptAppend).not.toContain('badly');
      const history = await ok<StudioHistory>('vic', 'GET', '/studio/packs/notes/history');
      expect(history.versions.map((v) => [v.number, v.inUse])).toEqual([
        [3, true],
        [2, false],
        [1, false],
      ]);
      // The work in progress still holds the bad change, to fix or to throw away.
      expect((await ok<StudioPack>('art', 'DELETE', '/studio/packs/notes/draft')).state).toBe(
        'published',
      );
      // And a version published after going back is still a plain step forward.
      await change('art', 'notes', [
        { op: 'setInstructions', agent: 'writer', text: 'Write well.\n' },
      ]);
      const fourth = await ok<StudioPublishResult>('oli', 'POST', '/studio/packs/notes/publish', {
        note: 'Better',
      });
      expect(fourth).toMatchObject({ inUse: true, version: { number: 4 } });

      const zip = await call('vic', 'GET', '/studio/packs/notes/export');
      expect(zip.status).toBe(200);
      expect(zip.raw.subarray(0, 2).toString()).toBe('PK');
    },
    120_000,
  );

  it.runIf(slow)(
    'previews, undoes, refuses a credential, and says who did what',
    async () => {
      await ok('art', 'POST', '/studio/packs', {
        name: 'scratch',
        description: 'For trying things.',
      });
      const before = (await ok<StudioDocument>('art', 'GET', '/studio/packs/scratch/document'))
        .text;

      const shown = await change(
        'art',
        'scratch',
        [{ op: 'addAgent', id: 'helper', agent: { kind: 'new' }, calledBy: [{ agent: 'lead' }] }],
        { preview: true },
      );
      expect(shown.saved).toBeUndefined();
      expect(shown.document.outline.agents.map((a) => a.id)).toEqual(['lead', 'helper']);
      expect(shown.diff.patch).toContain('+  helper:');
      expect((await ok<StudioDocument>('art', 'GET', '/studio/packs/scratch/document')).text).toBe(
        before,
      );

      const leak = await call<{ detail: string; errors: { field: string }[] }>(
        'art',
        'POST',
        '/studio/packs/scratch/changes',
        {
          changes: [
            {
              op: 'setTool',
              agent: 'lead',
              name: 'jira',
              server: {
                command: 'npx',
                env: { JIRA_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
              },
            },
          ],
        },
      );
      expect(leak.status).toBe(422);
      expect(leak.body.detail).toMatch(/credential/);
      expect((await ok<StudioDocument>('art', 'GET', '/studio/packs/scratch/document')).text).toBe(
        before,
      );

      const one = await change(
        'art',
        'scratch',
        [{ op: 'addAgent', id: 'helper', agent: { kind: 'new' }, calledBy: [{ agent: 'lead' }] }],
        { agent: 'builder' },
      );
      await change('ann', 'scratch', [{ op: 'removeAgent', id: 'helper' }]);
      const history = await ok<StudioHistory>('vic', 'GET', '/studio/packs/scratch/history');
      expect(history.saves.map((s) => [s.message, s.by.name, s.by.kind])).toEqual([
        ['Remove helper', 'Ann Admin', 'person'],
        ['Add helper', 'builder (for Art Author)', 'agent'],
        ['Start scratch', 'Art Author', 'person'],
      ]);
      const undone = await ok<StudioChangeResult>('art', 'POST', '/studio/packs/scratch/undo', {
        to: one.saved!.id,
      });
      expect(undone.document.outline.agents.map((a) => a.id)).toEqual(['lead', 'helper']);
      expect(undone.saved?.message).toBe('Go back to "Add helper"');

      // A viewer reads; only an author changes.
      expect(
        (
          await call('vic', 'POST', '/studio/packs/scratch/changes', {
            changes: [{ op: 'removeAgent', id: 'helper' }],
          })
        ).status,
      ).toBe(403);
    },
    60_000,
  );

  it.runIf(slow)(
    'keeps a hand-written pack as written, and asks before new access is used',
    async () => {
      // A pack someone wrote by hand, with a comment and a field the Studio has no control for, published once.
      await ok('ann', 'POST', '/studio/packs', { name: 'hand', description: 'Hand-written.' });
      const hand = [
        '# Written by hand.',
        'name: hand',
        'version: 0.4.0',
        'description: "Hand-written."',
        'tags: [mine]   # kept',
        'orchestrator: lead',
        'agents:',
        '    lead:',
        '        config:',
        '            agentCard: { name: lead, description: Leads }',
        '            claude:',
        '                model: claude-opus-5-5 # the big one',
        '                systemPromptAppend: You lead.',
        '',
      ].join('\n');
      await change('ann', 'hand', [{ op: 'writePack', text: hand }]);
      await ok('ann', 'POST', '/studio/packs/hand/publish', { note: 'As written' });

      const edited = await change('ann', 'hand', [
        { op: 'setModel', agent: 'lead', model: 'claude-sonnet-5-5' },
      ]);
      expect(edited.exact).toBe(true);
      await ok('ann', 'POST', '/studio/packs/hand/publish', { note: 'Smaller model' });
      const diff = await ok<StudioDiff>('vic', 'GET', '/studio/packs/hand/diff?from=1&to=2');
      const lines = diff.patch.split('\n').filter((l) => /^[+-][^+-]/.test(l));
      expect(lines).toEqual([
        '-                model: claude-opus-5-5 # the big one',
        '+                model: claude-sonnet-5-5 # the big one',
      ]);

      // A new tool is new access: the operator publishes the version, and it waits for a person who may allow it.
      await change('art', 'hand', [
        { op: 'setTool', agent: 'lead', name: 'wiki', server: { url: 'https://wiki.example/mcp' } },
      ]);
      const preview = await ok<StudioPublishPreview>('oli', 'GET', '/studio/packs/hand/publish');
      expect(preview.permissions.map((p) => p.kind).sort()).toEqual(['mcp_server', 'network']);
      const waiting = await ok<StudioPublishResult>('oli', 'POST', '/studio/packs/hand/publish', {
        note: 'Wiki',
      });
      expect(waiting).toMatchObject({
        inUse: false,
        needs: { mayAllow: false },
        version: { number: 3, inUse: false },
      });
      expect(waiting.pack.waiting?.version).toBe(3);
      expect(waiting.pack.inUse?.number).toBe(2);
      const allowed = await ok<StudioPublishResult>('ann', 'POST', '/studio/packs/hand/use', {
        version: 3,
        consent: { granted: waiting.needs!.permissions.map((p) => p.id) },
      });
      expect(allowed).toMatchObject({ inUse: true, version: { number: 3, inUse: true } });

      // A copy is a pack of its own; the original is not touched.
      const copy = await ok<StudioPack>('art', 'POST', '/studio/packs', {
        name: 'hand-two',
        description: 'Mine now.',
        from: { kind: 'pack', packId: 'pack_hand' },
      });
      expect(copy).toMatchObject({ state: 'new', copiedFrom: 'pack_hand' });
      const text = (await ok<StudioDocument>('art', 'GET', '/studio/packs/hand-two/document')).text;
      expect(text).toContain('# Written by hand.');
      expect(text).toContain('name: hand-two');
      expect(
        (await call('art', 'POST', '/studio/packs', { name: 'hand', description: 'x' })).status,
      ).toBe(409);
      const read = await ok<StudioDocument>('vic', 'GET', '/studio/catalog/pack_hand/document');
      expect(read).toMatchObject({ editable: false, at: { kind: 'installed' } });
    },
    120_000,
  );

  it('shows an organisation only its own packs', async () => {
    await ok('bea', 'POST', '/studio/packs', { name: 'theirs', description: 'Of organisation B.' });
    const mine = await ok<{ items: StudioPack[] }>('ann', 'GET', '/studio/packs');
    expect(mine.items.map((p) => p.name)).not.toContain('theirs');
    for (const [method, path, body] of [
      ['GET', '/studio/packs/theirs', undefined],
      ['GET', '/studio/packs/theirs/document', undefined],
      ['GET', '/studio/packs/theirs/history', undefined],
      ['GET', '/studio/packs/theirs/diff', undefined],
      ['GET', '/studio/packs/theirs/export', undefined],
      ['GET', '/studio/packs/theirs/trials', undefined],
      ['GET', '/studio/packs/theirs/file?path=x.md', undefined],
      ['GET', '/studio/packs/theirs/publish', undefined],
      ['POST', '/studio/packs/theirs/changes', { changes: [{ op: 'removeAgent', id: 'lead' }] }],
      ['POST', '/studio/packs/theirs/undo', { to: 'abcdef0' }],
      ['POST', '/studio/packs/theirs/publish', { note: 'x' }],
      ['POST', '/studio/packs/theirs/use', { version: 1 }],
      ['POST', '/studio/packs/theirs/rollback', { to: 1 }],
      ['POST', '/studio/packs/theirs/check', {}],
      ['POST', '/studio/packs/theirs/try', { text: 'x' }],
      ['POST', '/studio/packs/theirs/push', undefined],
      ['PUT', '/studio/packs/theirs/remote', { url: 'https://example.test/x.git' }],
      ['DELETE', '/studio/packs/theirs/draft', undefined],
      ['DELETE', '/studio/packs/theirs', undefined],
      ['GET', '/studio/catalog/pack_theirs/document', undefined],
    ] as const) {
      const r = await call('ann', method, path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    // And B can make a pack of the same name as one of A's.
    await ok('bea', 'POST', '/studio/packs', { name: 'notes-b', description: 'x' });
    expect(
      (await ok<{ items: StudioPack[] }>('bea', 'GET', '/studio/packs')).items
        .map((p) => p.name)
        .sort(),
    ).toEqual(['notes-b', 'theirs']);
  }, 60_000);
});
