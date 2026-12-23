import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ObjectStorage } from './storage.js';

const KINDS = ['artifacts', 'audit-blobs', 'snapshots'] as const;

/** What is in a directory; one that is not there is empty, one that cannot be read is an error. */
const entries = (dir: string) =>
  readdir(dir, { withFileTypes: true }).catch((e: unknown) => {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  });

/** The stored files under a directory. Every one is named by its hash; anything else is an upload that never finished. */
async function* stored(dir: string, at: readonly string[] = []): AsyncIterable<string[]> {
  for (const e of await entries(join(dir, ...at))) {
    if (e.isDirectory()) yield* stored(dir, [...at, e.name]);
    else if (e.isFile() && /^[0-9a-f]{64}$/.test(e.name)) yield [...at, e.name];
  }
}

/**
 * Copies the files an installation kept on disk into object storage, under the same paths. One that is there already with
 * the same size is skipped, so it can run again after a failure. The files on disk are left as they are.
 */
export async function copyFilesToStorage(
  home: string,
  storage: ObjectStorage,
): Promise<{ copied: number; skipped: number }> {
  const out = { copied: 0, skipped: 0 };
  for (const org of await entries(join(home, 'orgs')))
    for (const kind of KINDS) {
      const dir = join(home, 'orgs', org.name, kind);
      for await (const path of stored(dir)) {
        const file = join(dir, ...path);
        const { size } = await stat(file);
        const key = ['orgs', org.name, kind, ...path].join('/');
        if ((await storage.size(key)) === size) out.skipped++;
        else {
          await storage.put(key, { file, size });
          out.copied++;
        }
      }
    }
  return out;
}
