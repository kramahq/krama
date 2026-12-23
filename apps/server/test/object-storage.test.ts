import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { ORG_LOCAL } from '@kramahq/contract';
import { MemoryObjectStorage } from '@kramahq/object-store';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, createKrama, loadConfig } from '../src/index.js';
import { orgStorePath } from '../src/storage.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama object storage '));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 5 })));

const start = (home: string, objectStorage?: MemoryObjectStorage) =>
  createKrama({
    home,
    packs: [],
    definitions: [],
    backends: new BackendRegistry([]),
    ...(objectStorage ? { objectStorage } : {}),
  });
const file = (text: string) => ({
  runId: 'run_1',
  name: 'a.txt',
  type: 'file',
  mediaType: 'text/plain',
  producer: { type: 'user', id: 'u1' } as const,
  bytes: new TextEncoder().encode(text),
});

describe('a server that keeps its files in object storage', () => {
  it('copies what it had on disk, and from then on writes only to object storage', async () => {
    const home = tmp();
    const before = await start(home);
    const old = await before.tenant.artifacts.forOrg(ORG_LOCAL).put(file('from the disk'));
    await before.close();

    const storage = new MemoryObjectStorage();
    const krama = await start(home, storage);
    try {
      const artifacts = krama.tenant.artifacts.forOrg(ORG_LOCAL);
      const text = async (id: string) =>
        new TextDecoder().decode((await artifacts.read(id))?.bytes);
      expect(await text(old.id)).toBe('from the disk');

      const { id, sha256 } = await artifacts.put(file('new'));
      const ref = await krama.tenant
        .auditBlobs!.forOrg(ORG_LOCAL)
        .put(new TextEncoder().encode('a transcript body'), 'text/plain');
      expect(await text(id)).toBe('new');
      const keys = [...storage.objects.keys()];
      for (const hash of [old.sha256, sha256, ref.sha256])
        expect(keys.filter((k) => k.endsWith(hash))).toHaveLength(1);
      for (const [store, hash] of [
        ['artifacts', sha256],
        ['audit-blobs', ref.sha256],
      ] as const) {
        const dir = orgStorePath(home, ORG_LOCAL, store);
        const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
        expect(files.some((f) => f.endsWith(hash))).toBe(false);
      }
    } finally {
      await krama.close();
    }
  }, 60_000);

  it('does not start on a store it cannot use, and leaves nothing behind', async () => {
    const home = join(tmp(), 'home');
    const storage = new MemoryObjectStorage();
    storage.put = () => Promise.reject(new Error('Access Denied'));
    await expect(start(home, storage)).rejects.toThrow('Access Denied');
    expect(existsSync(home)).toBe(false);
  });

  it('reads its settings from the environment and refuses hard links with it', () => {
    const env = {
      KRAMA_HOME: tmp(),
      KRAMA_TOKEN: 'test-token-0123456789abcdef',
      KRAMA_OBJECT_STORE: 's3',
      KRAMA_S3_BUCKET: 'files',
      KRAMA_S3_REGION: 'eu-west-1',
    };
    expect(loadConfig({ env }).objectStore).toMatchObject({ kind: 's3', bucket: 'files' });
    expect(() => loadConfig({ env: { ...env, KRAMA_S3_BUCKET: '' } })).toThrow(ConfigError);
    expect(() => loadConfig({ env: { ...env, KRAMA_ATTACHMENTS_LINK: '1' } })).toThrow(
      'cannot be hard-linked',
    );
  });
});
