import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { SnapshotPart } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RunSnapshots } from '../src/index.js';

const posix = process.platform !== 'win32';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const SESSION_PATHS = ['{home}/.fake/sessions', '{agentDir}/session', '{workspace}/.fake'];

/** One machine: where a runner keeps workspaces, agents' own folders and a home directory. */
function machine(sessionPaths: Record<string, readonly string[]> = { 'a2a-fake': SESSION_PATHS }) {
  const root = mkdtempSync(join(tmpdir(), 'krama snap '));
  dirs.push(root);
  const at = {
    root,
    workspaces: join(root, 'workspaces'),
    agents: join(root, 'agents'),
    home: join(root, 'home'),
    staging: join(root, 'snapshots'),
  };
  const snapshots = new RunSnapshots({
    stagingDir: at.staging,
    workspaceRoot: at.workspaces,
    agentsDir: at.agents,
    home: at.home,
    sessionPaths: (b) => sessionPaths[b],
  });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  return { ...at, snapshots, put, shared: join(at.workspaces, 'runs', 'run_1', 'shared') };
}

/** Every file under a folder, by relative path, with its text. */
function tree(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out[rel] = `-> ${readlinkSync(join(dir, e.name))}`;
    else if (e.isDirectory()) Object.assign(out, { [`${rel}/`]: '' }, tree(join(dir, e.name), rel));
    else out[rel] = readFileSync(join(dir, e.name), 'utf8');
  }
  return out;
}

/** The whole of a part, as the control plane reads it: in ranges. */
async function bytesOf(
  s: RunSnapshots,
  runId: string,
  snapshotId: string,
  part: SnapshotPart,
  chunk = 64 * 1024,
): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for (let offset = 0; ;) {
    const r = await s.read(runId, snapshotId, part.id, offset, chunk);
    const data = Buffer.from(r.data, 'base64');
    pieces.push(data);
    offset += data.length;
    if (r.eof) break;
  }
  return Buffer.concat(pieces);
}

/** How a runner fetches parts from a control plane that holds these bytes. */
const serving =
  (held: Map<string, Buffer>, chunk = 64 * 1024) =>
  async (part: SnapshotPart, offset: number) => {
    const all = held.get(part.id)!;
    const data = all.subarray(offset, offset + chunk);
    return { data, eof: offset + data.length >= all.length };
  };

/** Saves a run on one machine and gives back what a control plane would then hold. */
async function saved(
  from: ReturnType<typeof machine>,
  agents: { id: string; backend: string }[] = [],
  maxBytes = 10_000_000,
) {
  const parts = await from.snapshots.take('run_1', 'snap_1', agents, maxBytes);
  const held = new Map<string, Buffer>();
  for (const p of parts) held.set(p.id, await bytesOf(from.snapshots, 'run_1', 'snap_1', p));
  return { parts, held };
}

/** An archive written by hand, to play a control plane that sends something a runner never made. */
function forged(records: (Record<string, unknown> | Buffer)[]): {
  part: SnapshotPart;
  bytes: Buffer;
} {
  const chunks: Buffer[] = [];
  for (const r of records) {
    if (Buffer.isBuffer(r)) {
      chunks.push(r);
      continue;
    }
    const json = Buffer.from(JSON.stringify(r));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(json.length);
    chunks.push(len, json);
  }
  const bytes = gzipSync(Buffer.concat(chunks));
  return {
    bytes,
    part: {
      id: 'workspace.shared',
      kind: 'workspace',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      files: 0,
    },
  };
}
const MAGIC = { t: 'magic', v: 'KRSNAP1' };

describe('a run is saved and put back on another machine', () => {
  it('gives back every file, folder and empty file of the workspaces, as they were', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'draft one');
    a.put(join(a.shared, 'src', 'deep', 'app.ts'), 'export const a = 1;\n');
    a.put(join(a.shared, 'empty.txt'), '');
    a.put(join(a.shared, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(a.shared, 'out', 'empty-dir'), { recursive: true });
    a.put(join(a.workspaces, 'runs', 'run_1', 'agents', 'agt_dev', 'scratch.txt'), 'mine');
    const { parts, held } = await saved(a);

    expect(parts.map((p) => [p.id, p.kind, p.files])).toEqual([
      ['workspace.shared', 'workspace', 4],
      ['workspace.agt_dev', 'workspace', 1],
    ]);
    for (const p of parts) {
      expect(held.get(p.id)!.length).toBe(p.sizeBytes);
      expect(createHash('sha256').update(held.get(p.id)!).digest('hex')).toBe(p.sha256);
    }

    const b = machine();
    expect(await b.snapshots.restore('run_1', 'snap_1', parts, serving(held))).toEqual({
      restored: ['workspace.shared', 'workspace.agt_dev'],
      alreadyRestored: false,
    });
    expect(tree(join(b.workspaces, 'runs', 'run_1'))).toEqual(
      tree(join(a.workspaces, 'runs', 'run_1')),
    );
    expect(statSync(join(b.shared, 'notes.md')).mtimeMs).toBeCloseTo(
      statSync(join(a.shared, 'notes.md')).mtimeMs,
      -2,
    );
  });

  it('leaves the attached files out: they are placed again when an agent is started', async () => {
    const a = machine();
    a.put(join(a.shared, 'inputs', 'brief.pdf'), 'x'.repeat(5000));
    a.put(join(a.shared, 'inputs', 'manifest.json'), '{}');
    a.put(join(a.shared, 'work', 'inputs', 'kept.txt'), 'not the attachments folder');
    const { parts, held } = await saved(a);
    const b = machine();
    await b.snapshots.restore('run_1', 'snap_1', parts, serving(held));
    expect(Object.keys(tree(b.shared)).sort()).toEqual([
      'work/',
      'work/inputs/',
      'work/inputs/kept.txt',
    ]);
  });

  it.skipIf(!posix)('keeps modes and links, and never writes through a link', async () => {
    const a = machine();
    a.put(join(a.shared, 'bin', 'run.sh'), '#!/bin/sh\n');
    chmodSync(join(a.shared, 'bin', 'run.sh'), 0o755);
    a.put(join(a.shared, 'ro', 'locked.txt'), 'read only');
    chmodSync(join(a.shared, 'ro', 'locked.txt'), 0o444);
    chmodSync(join(a.shared, 'ro'), 0o555);
    symlinkSync('bin/run.sh', join(a.shared, 'latest'));
    symlinkSync('/usr/bin/env', join(a.shared, 'env'));
    const { parts, held } = await saved(a);
    chmodSync(join(a.shared, 'ro'), 0o755);

    const b = machine();
    await b.snapshots.restore('run_1', 'snap_1', parts, serving(held));
    expect(statSync(join(b.shared, 'bin', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(b.shared, 'ro', 'locked.txt')).mode & 0o777).toBe(0o444);
    expect(statSync(join(b.shared, 'ro')).mode & 0o777).toBe(0o555);
    expect(readlinkSync(join(b.shared, 'latest'))).toBe('bin/run.sh');
    expect(readlinkSync(join(b.shared, 'env'))).toBe('/usr/bin/env');
    chmodSync(join(b.shared, 'ro'), 0o755);
  });

  it('saves the session files of the agents asked for, and only the folders their backend lists', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'x');
    a.put(join(a.home, '.fake', 'sessions', 'ctx_1.jsonl'), '{"turn":1}\n');
    a.put(join(a.home, '.fake', 'credentials.json'), 'a secret: never saved');
    a.put(join(a.home, '.ssh', 'id_ed25519'), 'never saved either');
    a.put(join(a.agents, 'agt_orch', 'session', 'bindings.json'), '{"ctx_1":"s1"}');
    a.put(join(a.agents, 'agt_orch', 'config.json'), '{"token":"never saved"}');
    a.put(join(a.agents, 'agt_other', 'session', 'bindings.json'), 'not asked for');
    const { parts, held } = await saved(a, [{ id: 'agt_orch', backend: 'a2a-fake' }]);
    expect(parts.map((p) => p.id)).toEqual([
      'workspace.shared',
      'session.backend.a2a-fake',
      'session.agent.agt_orch',
    ]);

    const b = machine();
    await b.snapshots.restore('run_1', 'snap_1', parts, serving(held));
    expect(tree(b.home)).toEqual({
      '.fake/': '',
      '.fake/sessions/': '',
      '.fake/sessions/ctx_1.jsonl': '{"turn":1}\n',
    });
    expect(tree(b.agents)).toEqual({
      'agt_orch/': '',
      'agt_orch/session/': '',
      'agt_orch/session/bindings.json': '{"ctx_1":"s1"}',
    });
  });

  it('saves no session part for a backend that lists no folder, or whose folders are not there yet', async () => {
    const a = machine({ 'a2a-fake': SESSION_PATHS, 'a2a-plain': [] });
    a.put(join(a.shared, 'notes.md'), 'x');
    const { parts } = await saved(a, [
      { id: 'agt_1', backend: 'a2a-fake' },
      { id: 'agt_2', backend: 'a2a-plain' },
    ]);
    expect(parts.map((p) => p.id)).toEqual(['workspace.shared']);
  });
});

describe('asking again is the same snapshot', () => {
  it('answers a repeated take with the parts it made, even when the files have changed since', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'draft one');
    const first = await a.snapshots.take('run_1', 'snap_1', [], 1_000_000);
    a.put(join(a.shared, 'notes.md'), 'draft two, written after the snapshot');
    expect(await a.snapshots.take('run_1', 'snap_1', [], 1_000_000)).toEqual(first);
    // Another snapshot id is another snapshot.
    const second = await a.snapshots.take('run_1', 'snap_2', [], 1_000_000);
    expect(second[0]!.sha256).not.toBe(first[0]!.sha256);
  });

  it('puts a snapshot back once: a second restore changes nothing, whatever was written since', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'draft one');
    const { parts, held } = await saved(a);
    const b = machine();
    await b.snapshots.restore('run_1', 'snap_1', parts, serving(held));
    b.put(join(b.shared, 'notes.md'), 'the agent carried on');
    const fetched: string[] = [];
    const again = await b.snapshots.restore('run_1', 'snap_1', parts, async (p, o) => {
      fetched.push(p.id);
      return serving(held)(p, o);
    });
    expect(again.alreadyRestored).toBe(true);
    expect(fetched).toEqual([]);
    expect(readFileSync(join(b.shared, 'notes.md'), 'utf8')).toBe('the agent carried on');
  });

  it('is read and fetched in ranges of any size', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'draft one');
    const [part] = await a.snapshots.take('run_1', 'snap_1', [], 1_000_000);
    const whole = await bytesOf(a.snapshots, 'run_1', 'snap_1', part!);
    expect(await bytesOf(a.snapshots, 'run_1', 'snap_1', part!, 16)).toEqual(whole);
    expect(await a.snapshots.read('run_1', 'snap_1', part!.id, whole.length, 16)).toMatchObject({
      data: '',
      eof: true,
    });
    const b = machine();
    await b.snapshots.restore(
      'run_1',
      'snap_1',
      [part!],
      serving(new Map([[part!.id, whole]]), 16),
    );
    expect(readFileSync(join(b.shared, 'notes.md'), 'utf8')).toBe('draft one');
  });

  it('forgets what it staged for a run when the run is released', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'x');
    const [part] = await a.snapshots.take('run_1', 'snap_1', [], 1_000_000);
    await a.snapshots.forget('run_1');
    await expect(a.snapshots.read('run_1', 'snap_1', part!.id, 0, 10)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('a snapshot that is too large, damaged or not a runner’s own is refused', () => {
  it('stops as soon as the parts pass the limit, and leaves nothing behind', async () => {
    const a = machine();
    // Random bytes do not compress.
    a.put(
      join(a.shared, 'big.bin'),
      Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7919) % 251)).toString('latin1'),
    );
    a.put(join(a.shared, 'noise.bin'), createHash('sha512').update('x').digest('hex').repeat(2000));
    await expect(a.snapshots.take('run_1', 'snap_1', [], 2_000)).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(existsSync(join(a.staging, 'run_1', 'snap_1'))).toBe(false);
  });

  it('refuses bytes that do not match the size and hash they came with, and keeps what was there', async () => {
    const a = machine();
    a.put(join(a.shared, 'notes.md'), 'draft one');
    const { parts, held } = await saved(a);
    const bad = Buffer.from(held.get('workspace.shared')!);
    bad[bad.length - 5] = bad[bad.length - 5]! ^ 0xff;
    const b = machine();
    b.put(join(b.shared, 'already.txt'), 'here before');
    await expect(
      b.snapshots.restore('run_1', 'snap_1', parts, serving(new Map([['workspace.shared', bad]]))),
    ).rejects.toMatchObject({ code: 'digest_mismatch' });
    expect(tree(b.shared)).toEqual({ 'already.txt': 'here before' });
    // Nothing says it was put back, so the next try starts over.
    expect(await b.snapshots.wasRestored('run_1', 'snap_1')).toBe(false);
  });

  for (const path of ['../escape.txt', '/etc/passwd', 'a/../../b', 'a//b', 'C:/x', 'a\\..\\b'])
    it(`refuses an entry that would leave its folder (${path})`, async () => {
      const b = machine();
      b.put(join(b.shared, 'already.txt'), 'here before');
      const { part, bytes } = forged([
        MAGIC,
        { t: 'root', key: 'workspace' },
        { t: 'file', path, mode: 0o644, size: 2, mtimeMs: 0 },
        Buffer.from('hi'),
        { t: 'end', files: 1 },
      ]);
      await expect(
        b.snapshots.restore('run_1', 'snap_1', [part], serving(new Map([[part.id, bytes]]))),
      ).rejects.toMatchObject({ code: expect.stringMatching(/invalid_params|digest_mismatch/) });
      expect(tree(b.shared)).toEqual({ 'already.txt': 'here before' });
      expect(existsSync(join(b.root, 'escape.txt'))).toBe(false);
      expect(readdirSync(dirname(b.shared))).toEqual(['shared']);
    });

  it('refuses an archive that is cut short, even when its hash is right', async () => {
    const b = machine();
    const { part, bytes } = forged([
      MAGIC,
      { t: 'root', key: 'workspace' },
      { t: 'file', path: 'a.txt', mode: 0o644, size: 2, mtimeMs: 0 },
      Buffer.from('hi'),
    ]);
    await expect(
      b.snapshots.restore('run_1', 'snap_1', [part], serving(new Map([[part.id, bytes]]))),
    ).rejects.toMatchObject({ code: 'digest_mismatch' });
    expect(existsSync(b.shared)).toBe(false);
  });

  it('has no place for a folder its own backend descriptor does not list', async () => {
    const b = machine();
    const sent = forged([
      { ...MAGIC, backend: 'a2a-fake' },
      { t: 'root', key: '{home}/.ssh' },
      { t: 'file', path: 'authorized_keys', mode: 0o600, size: 3, mtimeMs: 0 },
      Buffer.from('key'),
      { t: 'end', files: 1 },
    ]);
    for (const id of ['session.backend.a2a-fake', 'session.agent.agt_1', 'workspace.shared']) {
      const part = { ...sent.part, id, kind: 'session' as const };
      await expect(
        b.snapshots.restore(
          'run_1',
          `snap_${id.length}`,
          [part],
          serving(new Map([[id, sent.bytes]])),
        ),
      ).rejects.toMatchObject({ code: 'policy_denied' });
    }
    expect(existsSync(join(b.home, '.ssh'))).toBe(false);
  });

  it('does not put an agent’s session files under another backend’s folders, or a workspace part outside the run', async () => {
    const b = machine({ 'a2a-fake': ['{agentDir}/session'], 'a2a-other': ['{agentDir}/state'] });
    const sent = forged([
      { ...MAGIC, backend: 'a2a-unknown' },
      { t: 'root', key: '{agentDir}/session' },
      { t: 'end', files: 0 },
    ]);
    const part = { ...sent.part, id: 'session.agent.agt_1', kind: 'session' as const };
    await expect(
      b.snapshots.restore('run_1', 'snap_1', [part], serving(new Map([[part.id, sent.bytes]]))),
    ).rejects.toMatchObject({ code: 'policy_denied' });
    const ws = forged([MAGIC, { t: 'root', key: 'workspace' }, { t: 'end', files: 0 }]);
    for (const id of ['workspace...', 'workspace.a..b', 'workspace.']) {
      await expect(
        b.snapshots.restore(
          'run_1',
          'snap_2',
          [{ ...ws.part, id }],
          serving(new Map([[id, ws.bytes]])),
        ),
      ).rejects.toMatchObject({ code: 'invalid_params' });
    }
  });
});
