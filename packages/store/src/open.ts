import { mkdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { schema } from './db.js';
import { migrate } from './migrate.js';
import { PgAuditLedgers } from './audit.js';
import { PgEventLogs, type PgEventLogOptions } from './events.js';
import { prepareRls, type RlsAccess } from './scope.js';
import { PgMemories, PgTenantStore } from './store.js';
import { PgDocuments, PgNamedLeases } from './documents.js';
import { PgIdempotencyRecords, PgOperationRecords } from './requests.js';
import { PgLeaderLeases, PgReplicaDirectory, PgRolloutStore, PgRunLeases } from './replicas.js';
import { pgNotifier, pgliteNotifier, type ListenClient, type PgNotifier } from './replica-bus.js';

/**
 * A database opened for Krama. Every port that holds tenant data is a root that hands out one organisation's view
 * (`forOrg`); nothing here reads tenant data without naming an organisation (ADR-0036).
 */
export interface OpenedStore {
  store: PgTenantStore;
  /** Persisted event logs on the same database. */
  events: PgEventLogs;
  memory: PgMemories;
  /** The hash-chained audit record (ADR-0013) on the same database, per organisation. */
  ledger: PgAuditLedgers;
  /**
   * The raw connection, as the user it connected as. Tenant tables are under row-level security, so for a plain role this
   * sees no tenant rows at all; a superuser sees everything (it bypasses row-level security). For migrations and tests.
   */
  db: Db;
  /** How the connection is kept under row-level security (the plain role it drops to, if it has to). */
  rls: RlsAccess;
  /** Run leases (which replica drives which run) on the same database (M13.6b). */
  leases: PgRunLeases;
  /** Named leases for work one replica does at a time, such as sizing the sandbox pools (M13.6c). */
  leader: PgLeaderLeases;
  /** The runner-version rollout, one document for the deployment, on the same database (M13.6b). */
  rollout: PgRolloutStore;
  /** Each organisation's JSON documents, for servers that share no disk. */
  documents: PgDocuments;
  /** Named leases of an organisation: what one server at a time does for it. */
  orgLeases: PgNamedLeases;
  /** Long-running operations, and the `Idempotency-Key`s used, for servers that answer for each other. */
  operations: PgOperationRecords;
  idempotency: PgIdempotencyRecords;
  /** Which replicas are alive, on the same database (M13.6b). */
  replicas: PgReplicaDirectory;
  /** Asks the database a trivial question: rejects when it does not answer (readiness). */
  ping(): Promise<void>;
  /** `LISTEN/NOTIFY` on this database: the replica bus runs on it. */
  notifier(): PgNotifier;
  /** Migrations applied by this call (empty when already up to date). */
  applied: string[];
  close(): Promise<void>;
}

/**
 * Runs the migrations on a database and builds the stores on it. `openPglite` and `openPostgres` call this; it is
 * exported for tests that prepare a database before Krama opens it.
 */
export async function openOn(
  db: Db,
  close: () => Promise<void>,
  log: PgEventLogOptions = {},
): Promise<OpenedStore> {
  const applied = await migrate(db);
  const rls = await prepareRls(db);
  const ledger = new PgAuditLedgers(db, rls);
  const client = (db as unknown as { $client?: unknown }).$client;
  return {
    store: new PgTenantStore(db, rls, ledger),
    events: new PgEventLogs(db, rls, log),
    memory: new PgMemories(db, rls),
    ledger,
    db,
    rls,
    ping: async () => {
      await db.execute(sql`select 1`);
    },
    leases: new PgRunLeases(db, rls),
    leader: new PgLeaderLeases(db),
    rollout: new PgRolloutStore(db),
    documents: new PgDocuments(db, rls),
    orgLeases: new PgNamedLeases(db, rls),
    operations: new PgOperationRecords(db, rls),
    idempotency: new PgIdempotencyRecords(db, rls),
    replicas: new PgReplicaDirectory(db),
    notifier: () => {
      if (client instanceof pg.Pool) return pgNotifier(client);
      if (client && typeof (client as ListenClient).listen === 'function')
        return pgliteNotifier(client as ListenClient);
      throw new Error(
        'This database cannot LISTEN: it was not opened by openPglite or openPostgres',
      );
    },
    applied,
    close,
  };
}

/**
 * Local, embedded Postgres (WASM, no native modules). `dataDir` omitted = in-memory.
 * One process owns a data directory at a time.
 *
 * PGlite connects as its built-in superuser, which row-level security never applies to, so every tenant transaction
 * drops to the plain role `krama_app` (created on first open) before it sets its organisation.
 */
export async function openPglite(
  dataDir?: string,
  log: PgEventLogOptions = {},
): Promise<OpenedStore> {
  // PGlite makes the last folder only: a home that does not exist yet (`--home new --token …`) would stop the server.
  if (dataDir && !/^[a-z]+:\/\//i.test(dataDir)) await mkdir(dataDir, { recursive: true });
  const client = new PGlite(dataDir);
  await client.waitReady;
  const db = drizzlePglite(client, { schema }) as unknown as Db;
  return openOn(db, () => client.close(), log);
}

/**
 * Hosted Postgres.
 *
 * Row-level security is the backstop for organisation isolation, and Postgres never applies it to a superuser or a role
 * with `BYPASSRLS`. Operators should connect as a plain role that owns the Krama tables (it creates them through the
 * migrations, so it needs `CREATE` on the schema): `FORCE ROW LEVEL SECURITY` holds the owner to the policies. If the
 * connection is a superuser or has `BYPASSRLS` instead, Krama creates the plain role `krama_app` (this needs a superuser
 * or `CREATEROLE`), grants it the table privileges and switches to it inside every tenant transaction; that works, but a
 * stray query outside those transactions is then not held back by the policies.
 */
export async function openPostgres(
  connectionString: string,
  log: PgEventLogOptions = {},
): Promise<OpenedStore> {
  const pool = new pg.Pool({ connectionString });
  const db = drizzlePg(pool, { schema }) as unknown as Db;
  return openOn(db, () => pool.end(), log);
}
