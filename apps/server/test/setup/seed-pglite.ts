import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

/**
 * Starting a server on a new home directory opens a new embedded Postgres and runs every migration on it: about seven
 * seconds on a loaded machine, and almost every server test does it, some twice (a restart is a second start). This
 * keeps one migrated data directory, built once per set of migrations and shared by every test file and run, and
 * copies it in when a test opens a database in a directory that is not there yet. The store still runs its own
 * migration step on what it opens (nothing left to apply), so the database is the one a first start would make.
 * Tests of migrating itself build their own databases and are not affected.
 */
vi.mock('@kramahq/store', async (importOriginal) => {
  const real = await importOriginal<typeof import('@kramahq/store')>();
  let template: Promise<string> | undefined;
  const migrated = (): Promise<string> =>
    (template ??= (async () => {
      const key = createHash('sha256')
        .update(JSON.stringify(real.MIGRATIONS))
        .digest('hex')
        .slice(0, 16);
      const done = join(tmpdir(), `krama-test-pglite-${key}`);
      if (existsSync(done)) return done;
      const work = mkdtempSync(join(tmpdir(), 'krama-test-pglite-build-'));
      const dir = join(work, 'db');
      await (await real.openPglite(dir)).close();
      try {
        renameSync(dir, done); // another worker may have finished first: its copy is the same
      } catch {
        if (!existsSync(done)) throw new Error('could not keep the migrated test database');
      }
      rmSync(work, { recursive: true, force: true });
      return done;
    })());
  return {
    ...real,
    openPglite: async (dataDir?: string, log?: Parameters<typeof real.openPglite>[1]) => {
      if (dataDir && (!existsSync(dataDir) || readdirSync(dataDir).length === 0)) {
        mkdirSync(dataDir, { recursive: true });
        cpSync(await migrated(), dataDir, { recursive: true });
      }
      return real.openPglite(dataDir, log);
    },
  };
});
