/**
 * Real servers, each a process of its own with a home of its own, on one Postgres and one S3 store, asked in turn as
 * behind a load balancer that knows nothing of sessions. Runs where both services are given (`multi-server` in CI) and
 * needs the server to have been built. What it cannot show is in `shared-state.test.ts`, with the servers in one process.
 *
 * To kill a server in the middle of something and not near it, each has a `git` of its own that can be told to stop at
 * one command, and says that it did.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { API_BASE_PATH, type Operation } from '@kramahq/contract';
import { checkStorage, openObjectStorage } from '@kramahq/object-store';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentConfig, cleanup, remote } from './agent-pool-fixture.js';

const pgUrl = process.env.KRAMA_TEST_POSTGRES_URL;
const s3Url = process.env.KRAMA_TEST_S3_ENDPOINT;
const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const TOKEN = randomBytes(24).toString('hex');
const IDENTITY_KEY = randomBytes(32).toString('base64');
const LEASE_SECONDS = 4;
const bucket = 'krama-processes';
const database = `krama_processes_${randomBytes(6).toString('hex')}`;
const root = mkdtempSync(join(tmpdir(), 'krama processes '));

const query = async <T extends object>(statement: string, db?: string): Promise<T[]> => {
  const url = new URL(pgUrl!);
  if (db) url.pathname = `/${db}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    return (await client.query<T>(statement)).rows;
  } finally {
    await client.end();
  }
};
const until = async <T>(
  what: string,
  get: () => Promise<T> | T,
  ok: (v: T) => unknown = Boolean,
): Promise<T> => {
  const end = Date.now() + 60_000;
  let last: T | undefined;
  while (Date.now() < end) {
    last = await get();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}. Last: ${JSON.stringify(last)?.slice(0, 600)}`);
};

interface Answer<T = Record<string, unknown>> {
  status: number;
  body: T;
  replayed: boolean;
}
class Server {
  private log = '';
  url = '';
  private constructor(
    readonly name: string,
    readonly home: string,
    readonly process: ChildProcess,
    private readonly hold: string,
  ) {
    for (const s of [process.stdout!, process.stderr!])
      s.on('data', (d: Buffer) => (this.log += d.toString()));
  }

  static async start(name: string): Promise<Server> {
    const home = join(root, name, 'home');
    const bin = join(root, name, 'bin');
    const hold = join(root, name, 'hold');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    // Stops at the command named in `hold`, and leaves its process id beside it.
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
if [ -f '${hold}' ]; then
  at=$(cat '${hold}')
  for a in "$@"; do
    if [ "$a" = "$at" ]; then echo $$ >> '${hold}.pids'; exec sleep 600; fi
  done
fi
PATH='${process.env.PATH ?? ''}' exec git "$@"
`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const child = spawn(process.execPath, [MAIN], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        HOME: home,
        KRAMA_HOME: home,
        KRAMA_HOST: '127.0.0.1',
        KRAMA_PORT: '0',
        KRAMA_TOKEN: TOKEN,
        KRAMA_IDENTITY_KEY: IDENTITY_KEY,
        KRAMA_DATABASE_URL: Object.assign(new URL(pgUrl!), { pathname: `/${database}` }).href,
        KRAMA_REPLICAS: '1',
        KRAMA_REPLICA_NAME: name,
        KRAMA_REPLICA_LEASE_SECONDS: String(LEASE_SECONDS),
        KRAMA_OBJECT_STORE: 's3',
        KRAMA_S3_BUCKET: bucket,
        KRAMA_S3_REGION: 'us-east-1',
        KRAMA_S3_ENDPOINT: s3Url!,
        KRAMA_S3_FORCE_PATH_STYLE: 'true',
        KRAMA_OBJECT_STORE_PREFIX: database,
        AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
    const s = new Server(name, home, child, hold);
    servers.push(s);
    s.url = await until(
      `${name} to listen`,
      () => {
        if (child.exitCode !== null) throw new Error(`${name} did not start:\n${s.log}`);
        return /listening on (http:\S+)\/api\/v1/.exec(s.log)?.[1] ?? '';
      },
      Boolean,
    ).catch((e: Error) => {
      throw new Error(`${e.message}\n${s.log}`);
    });
    return s;
  }

  async ask<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<Answer<T>> {
    const res = await fetch(`${this.url}${API_BASE_PATH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: (text ? JSON.parse(text) : undefined) as T,
      replayed: res.headers.get('idempotent-replayed') === 'true',
    };
  }

  /** The same, when it must work. */
  async call<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<T> {
    const a = await this.ask<T>(method, path, body, key);
    if (a.status >= 300)
      throw new Error(
        `${this.name}: ${method} ${path}: ${a.status} ${JSON.stringify(a.body)}\n${this.log}`,
      );
    return a.body;
  }

  /** From now on this server's git stops at `command` and does not go on. */
  holdAt(command: string): void {
    writeFileSync(this.hold, command);
  }
  held(): Promise<unknown> {
    return until(`${this.name} to be held`, () => existsSync(`${this.hold}.pids`));
  }

  /** `kill -9`: nothing it was doing is finished, and nobody is told. */
  async kill(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      const gone = once(this.process, 'exit');
      this.process.kill('SIGKILL');
      await gone;
    }
    const pids = `${this.hold}.pids`;
    for (const pid of existsSync(pids)
      ? readFileSync(pids, 'utf8').split('\n').filter(Boolean)
      : [])
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // It ended by itself.
      }
  }
}
const servers: Server[] = [];

interface Preview {
  previewId: string;
  manifestDigest: string;
  permissions: { id: string }[];
}
const review = (p: Preview) => ({
  previewId: p.previewId,
  manifestDigest: p.manifestDigest,
  consent: { granted: p.permissions.map((x) => x.id), declined: [] },
});
const ended = (o: Operation) => !['queued', 'running'].includes(o.status);
const packText = (agents: string, name: string) => `
name: ${name}
version: 0.1.0
description: Notes from an agent in another repository.
engine: ">=0.1.0"
orchestrator: planner
agents:
  planner:
    git: "${agents.replace(/\\/g, '/')}@main#planner"
`;

describe.skipIf(!pgUrl || !s3Url || process.platform === 'win32')(
  'servers that are processes, on one Postgres and one S3 store',
  () => {
    let a: Server;
    let b: Server;
    let c: Server;
    let packs: Awaited<ReturnType<typeof remote>>;
    let agentsUrl: string;

    /** Each request goes to the next server that is there. */
    let turn = 0;
    const next = (...of: Server[]): Server => of[turn++ % of.length]!;

    beforeAll(async () => {
      const s3 = new S3Client({ region: 'us-east-1', endpoint: s3Url!, forcePathStyle: true });
      await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((e: Error) => {
        if (!/BucketAlready/.test(e.name)) throw e;
      });
      s3.destroy();
      // A store that has just started answers before it can store.
      const storage = await openObjectStorage({
        kind: 's3',
        bucket,
        region: 'us-east-1',
        prefix: 'probe/',
        endpoint: s3Url!,
        forcePathStyle: true,
      });
      await checkStorage(storage);
      storage.close();
      await query(`create database ${database}`);

      const agents = await remote();
      await agents.commit({ 'planner/config.json': agentConfig('planner') });
      agentsUrl = agents.url;
      packs = await remote();
      await packs.commit({ 'notes/krama-pack.yaml': packText(agentsUrl, 'notes') });
      // Both at once: they find an empty database, and each wants to make its tables.
      [a, b] = await Promise.all([Server.start('a'), Server.start('b')]);
    }, 180_000);

    afterAll(async () => {
      for (const s of servers) await s.kill();
      if (pgUrl && s3Url) await query(`drop database if exists ${database} with (force)`);
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      cleanup();
    }, 60_000);

    const preview = async (path: string, ...on: Server[]): Promise<Preview> => {
      const op = await next(...on).call<Operation>('POST', '/packs/preview', {
        source: { url: packs.url, ref: 'main', path },
      });
      const done = await until(
        'the preview',
        () => next(...on).call<Operation>('GET', `/operations/${op.id}`),
        ended,
      );
      expect(done).toMatchObject({ status: 'succeeded' });
      return done.result as unknown as Preview;
    };

    it('install a pack through one and use it through the other, once for each key', async () => {
      const p = await preview('notes', a, b);
      const installs = await Promise.all(
        [a, b, a, b].map((s) =>
          s.ask<{ id: string }>('POST', '/packs', review(p), 'install-notes'),
        ),
      );
      expect(installs.filter((x) => ![201, 409].includes(x.status))).toEqual([]);
      expect(installs.filter((x) => x.status === 201 && !x.replayed)).toHaveLength(1);
      for (const s of [a, b]) {
        const again = await s.ask<{ id: string }>('POST', '/packs', review(p), 'install-notes');
        expect(again).toMatchObject({ status: 201, replayed: true, body: { id: 'pack_notes' } });
        expect(await s.call('GET', '/packs/pack_notes')).toMatchObject({ version: '0.1.0' });
      }
      const body = { packId: 'pack_notes', title: 'Notes', input: { text: 'Take a note' } };
      const run = await b.call<{ id: string }>('POST', '/runs', body, 'run-1');
      const same = await a.ask<{ id: string }>('POST', '/runs', body, 'run-1');
      expect(same).toMatchObject({ status: 201, replayed: true, body: { id: run.id } });
      const runs = await a.call<{ items: { id: string; packId: string }[] }>('GET', '/runs');
      expect(runs.items.map((r) => r.id)).toEqual([run.id]);
      await b.call('POST', `/runs/${run.id}/stop`, {}).catch(() => undefined);
    }, 120_000);

    const add = (s: Server, id: string) =>
      s.ask('POST', '/studio/packs/news/changes', {
        changes: [
          {
            op: 'addAgent',
            id,
            agent: { kind: 'new', role: id, description: `Does ${id}.` },
            calledBy: [{ agent: 'lead' }],
          },
        ],
      });
    const agentsOf = async (s: Server): Promise<string[]> => {
      const { text } = await s.call<{ text: string }>('GET', '/studio/packs/news/document');
      return ['checker', 'editor', 'critic', 'writer', 'proof', 'lost', 'after'].filter((x) =>
        new RegExp(`^  ${x}:`, 'm').test(text),
      );
    };

    it('change a Studio pack in turn and at the same moment, and lose nothing', async () => {
      await a.call('POST', '/studio/packs', { name: 'news', description: 'Writes.' });
      for (const [s, id] of [
        [a, 'checker'],
        [b, 'editor'],
      ] as const)
        expect(await add(s, id)).toMatchObject({ status: 200 });
      expect(await agentsOf(a)).toEqual(['checker', 'editor']);
      const both = await Promise.all([add(a, 'critic'), add(b, 'writer'), add(a, 'proof')]);
      expect(both.map((x) => x.status)).toEqual([200, 200, 200]);
      for (const s of [a, b])
        expect(await agentsOf(s)).toEqual(['checker', 'editor', 'critic', 'writer', 'proof']);
    }, 120_000);

    it('go on after one is killed in the middle of a change, from what was last kept', async () => {
      const before = await agentsOf(b);
      // The change is committed on A's disk and A is about to store it: it has the lease, and nothing is kept yet.
      a.holdAt('bundle');
      const lost = add(a, 'lost').then(
        (x) => `answered ${x.status}`,
        () => 'cut off',
      );
      await a.held();
      const leases = () =>
        query<{ name: string }>(
          `select name from org_leases where name like 'repository/%' and expires_at > now()`,
          database,
        );
      expect(await leases()).toHaveLength(1);
      // A is alive and works on it: B reads what was kept, and does not get in between.
      expect(await agentsOf(b)).toEqual(before);

      await a.kill();
      expect(await lost).toBe('cut off');
      expect(await add(b, 'after')).toMatchObject({ status: 200 });
      expect(await agentsOf(b)).toEqual([...before, 'after']);
    }, 120_000);

    it('a third with an empty disk has all of it', async () => {
      c = await Server.start('c');
      expect(readdirSync(c.home)).not.toContain('token');
      expect(await agentsOf(c)).toEqual(await agentsOf(b));
      expect(await c.call('GET', '/packs/pack_notes')).toMatchObject({ version: '0.1.0' });
      const runs = await c.call<{ items: { packId: string }[] }>('GET', '/runs');
      expect(runs.items.map((r) => r.packId)).toEqual(['pack_notes']);
      expect(await add(c, 'lost')).toMatchObject({ status: 200 });
      expect(await agentsOf(b)).toEqual(await agentsOf(c));
    }, 120_000);

    it('end what a killed server was doing, and never do it a second time in silence', async () => {
      // A commit C does not have, so that both looking at it and installing it have to fetch it there.
      await packs.commit({ 'later/krama-pack.yaml': packText(agentsUrl, 'later') });
      const p = await preview('later', b);
      c.holdAt('fetch');
      const op = await c.call<Operation>('POST', '/packs/preview', {
        source: { url: packs.url, ref: 'main', path: 'later' },
      });
      const install = c.ask('POST', '/packs', review(p), 'install-later').then(
        (x) => `answered ${x.status} ${JSON.stringify(x.body)}`,
        () => 'cut off',
      );
      await c.held();
      expect(await b.call('GET', `/operations/${op.id}`)).toMatchObject({ status: 'running' });
      await until('the key to be taken', () =>
        query(`select 1 from org_idempotency_keys where key = 'install-later'`, database).then(
          (rows) => rows.length,
        ),
      );
      const again = () => b.ask<{ detail: string }>('POST', '/packs', review(p), 'install-later');
      const waiting = await again();
      expect(waiting.status).toBe(409);
      expect(waiting.body.detail).toMatch(/still being processed/);

      // Longer than a lease: C is only slow, and says so.
      await new Promise((r) => setTimeout(r, LEASE_SECONDS * 1500));
      expect(await b.call('GET', `/operations/${op.id}`)).toMatchObject({ status: 'running' });

      await c.kill();
      expect(await install).toBe('cut off');
      const over = await until(
        'the operation to end',
        () => b.call<Operation>('GET', `/operations/${op.id}`),
        ended,
      );
      expect(over).toMatchObject({ status: 'failed', error: { title: 'Interrupted' } });
      const answer = await until(
        'the key to be given up',
        again,
        (x) => !/still being processed/.test(x.body.detail),
      );
      expect(answer).toMatchObject({ status: 409, replayed: false });
      expect(answer.body.detail).toMatch(/may have been carried out/);
      // Looked at, and it was not done: with a new key it is.
      expect((await b.ask('GET', '/packs/pack_later')).status).toBe(404);
      await b.call('POST', '/packs', review(await preview('later', b)), 'install-later-2');
      expect((await b.ask('GET', '/packs/pack_later')).status).toBe(200);
    }, 180_000);
  },
);
