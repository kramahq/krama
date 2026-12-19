import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll } from 'vitest';
import {
  MIGRATIONS,
  TENANT_TABLES,
  openOn,
  openPglite,
  type Db,
  type OpenedStore,
} from '../src/index.js';
import type { PgEventLogOptions } from '../src/events.js';

/**
 * Empty, migrated embedded databases, made quickly. Creating and migrating a new embedded Postgres costs seconds on a
 * loaded machine, and the contract suites used to do it for every test. This keeps one migrated copy on disk (built
 * once per set of migrations, shared by every test file and run) and starts databases from it. Tests that are about
 * opening, migrating or restarting a database call `openPglite` themselves.
 */
const templateFile = join(
  tmpdir(),
  `krama-test-store-${createHash('sha256').update(JSON.stringify(MIGRATIONS)).digest('hex').slice(0, 16)}.tar`,
);

let template: Promise<Blob> | undefined;
function migrated(): Promise<Blob> {
  return (template ??= (async () => {
    if (!existsSync(templateFile)) {
      const first = await openPglite();
      const dump = await (first.db as unknown as { $client: PGlite }).$client.dumpDataDir('none');
      await first.close();
      const part = `${templateFile}.${process.pid}.${Date.now()}`;
      writeFileSync(part, Buffer.from(await dump.arrayBuffer()));
      try {
        renameSync(part, templateFile); // another worker may have finished first: its copy is the same
      } catch {
        rmSync(part, { force: true });
      }
    }
    return new Blob([readFileSync(templateFile)]);
  })());
}

/** A migrated database in `dir` (a directory that does not exist yet), as `openPglite(dir)` would leave it after the first start. */
export async function openMigratedIn(
  dir: string,
  log: PgEventLogOptions = {},
): Promise<OpenedStore> {
  const client = new PGlite(dir, { loadDataDir: await migrated() });
  await client.waitReady;
  return openOn(drizzle(client) as unknown as Db, () => client.close(), log);
}

/**
 * A migrated in-memory database with every tenant table empty. The database is opened once per test file and emptied
 * before each test takes it, as the suites already do on a hosted Postgres that all their tests share. The store
 * around it is new each time (a test can choose its event-log retention), and its `close` leaves the database open
 * for the next test.
 */
let shared: Promise<{ client: PGlite; db: Db }> | undefined;

afterAll(async () => {
  const s = await shared?.catch(() => undefined);
  shared = undefined;
  await s?.client.close().catch(() => undefined);
});

export async function openFresh(log: PgEventLogOptions = {}): Promise<OpenedStore> {
  shared ??= (async () => {
    const client = new PGlite({ loadDataDir: await migrated() });
    await client.waitReady;
    return { client, db: drizzle(client) as unknown as Db };
  })();
  const { db } = await shared;
  // The audit tables refuse deleting rows unless their guard triggers are switched off.
  await db.execute(sql`alter table audit_records disable trigger user`);
  await db.execute(sql`alter table audit_heads disable trigger user`);
  await db.execute(sql.raw(`truncate ${TENANT_TABLES.join(', ')} restart identity`));
  await db.execute(sql`alter table audit_records enable trigger user`);
  await db.execute(sql`alter table audit_heads enable trigger user`);
  return openOn(db, async () => undefined, log);
}

/**
 * A migrated in-memory database that counts what a Postgres server would see as round trips (issue #91): every
 * statement, and the `begin` and `commit` of every transaction. PGlite runs in this process, so its own cost says
 * nothing about a hosted database; the count is what does.
 */
export async function openCounted(): Promise<{
  store: OpenedStore;
  /** Round trips since the last `reset`. */
  count(): number;
  /** The statements since the last `reset`, `begin` and `commit` included. */
  statements(): string[];
  reset(): void;
}> {
  const client = new PGlite({ loadDataDir: await migrated() });
  await client.waitReady;
  let seen: string[] = [];
  const counted = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop) {
        const v = Reflect.get(t, prop, t) as unknown;
        if (typeof v !== 'function') return v;
        if (prop === 'query' || prop === 'exec')
          return (text: string, ...rest: unknown[]) => {
            seen.push(text);
            return (v as (...a: unknown[]) => unknown).call(t, text, ...rest);
          };
        if (prop === 'transaction')
          return async (fn: (tx: object) => Promise<unknown>) => {
            seen.push('begin');
            try {
              return await (v as (f: typeof fn) => Promise<unknown>).call(t, (tx) =>
                fn(counted(tx)),
              );
            } finally {
              seen.push('commit');
            }
          };
        return (v as (...a: unknown[]) => unknown).bind(t);
      },
    });
  const store = await openOn(drizzle(counted(client)) as unknown as Db, () => client.close());
  seen = [];
  return {
    store,
    count: () => seen.length,
    statements: () => [...seen],
    reset: () => {
      seen = [];
    },
  };
}
