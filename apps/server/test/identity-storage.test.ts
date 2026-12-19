import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleConnection } from '@kramahq/engine/testing';
import { openPglite, schema, type OpenedStore } from '@kramahq/store';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/api/config.js';
import { createKrama } from '../src/compose.js';
import {
  IdentityKeyError,
  identityKey,
  openIdentity,
  syncIdentityFile,
} from '../src/identity/storage.js';

const home = mkdtempSync(join(tmpdir(), 'krama-identity-storage-'));
const opened: OpenedStore[] = [];
afterAll(async () => {
  await Promise.all(opened.map((o) => o.close()));
  rmSync(home, { recursive: true, force: true });
});

describe('the identity key', () => {
  it('is made once under the home and read again after', () => {
    const dir = mkdtempSync(join(home, 'key-'));
    const first = identityKey(dir);
    expect(first.source).toBe('file');
    expect(first.key.byteLength).toBe(32);
    expect(Buffer.from(identityKey(dir).key).equals(Buffer.from(first.key))).toBe(true);
    expect(readFileSync(join(dir, 'identity.key'), 'utf8').trim()).toBe(
      Buffer.from(first.key).toString('base64url'),
    );
    const given = Buffer.alloc(32, 7);
    expect(identityKey(dir, given)).toEqual({ key: given, source: 'environment' });
  });

  it('comes from KRAMA_IDENTITY_KEY, and a bad one stops the start without echoing it', () => {
    const key = Buffer.alloc(32, 3).toString('base64');
    const config = loadConfig({ argv: ['--home', home], env: { KRAMA_IDENTITY_KEY: key } });
    expect(Buffer.from(config.identityKey!).equals(Buffer.alloc(32, 3))).toBe(true);
    const bad = 'not-a-key-value';
    try {
      loadConfig({ argv: ['--home', home], env: { KRAMA_IDENTITY_KEY: bad } });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain(bad);
    }
  });
});

describe('previous identity keys (issue #90)', () => {
  it('come from KRAMA_IDENTITY_KEY_PREVIOUS, only with a new key, and a bad one is not echoed', () => {
    const key = Buffer.alloc(32, 3).toString('base64');
    const old = [Buffer.alloc(32, 4), Buffer.alloc(32, 5)].map((b) => b.toString('base64'));
    const config = loadConfig({
      argv: ['--home', home],
      env: { KRAMA_IDENTITY_KEY: key, KRAMA_IDENTITY_KEY_PREVIOUS: old.join(', ') },
    });
    expect(config.identityKeyPrevious?.map((k) => Buffer.from(k)[0])).toEqual([4, 5]);
    expect(() =>
      loadConfig({ argv: ['--home', home], env: { KRAMA_IDENTITY_KEY_PREVIOUS: old[0]! } }),
    ).toThrow(/set KRAMA_IDENTITY_KEY too/);
    const bad = 'not-a-previous-key';
    try {
      loadConfig({
        argv: ['--home', home],
        env: { KRAMA_IDENTITY_KEY: key, KRAMA_IDENTITY_KEY_PREVIOUS: bad },
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).not.toContain(bad);
    }
  });
});

/** Starts servers on one embedded database (seconds): runs with KRAMA_SLOW_TESTS=1, as CI and releases do. */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('replicas and the identity key', () => {
  it('refuses a second server with another key, and rotates when given the old one as previous', async () => {
    const o = await openPglite();
    opened.push(o);
    const start = (dir: string, key?: Uint8Array, previous?: Uint8Array[]) =>
      createKrama({
        home: mkdtempSync(join(home, dir)),
        store: o,
        packs: [],
        definitions: [],
        tickMs: 0,
        ...(key ? { identityKey: key } : {}),
        ...(previous ? { identityKeyPrevious: previous } : {}),
      });
    const A = Buffer.alloc(32, 11);
    const B = Buffer.alloc(32, 12);
    const first = await start('a-', A);
    expect(first.identityKey.state).toBe('recorded');
    await first.identity.directory
      .connections('org_local')
      .put(sampleConnection('idp_rot', 'org_local', { clientSecret: 'kept-across-rotation' }));
    await first.close();

    // A replica that made its own key file: refused, with what to do, and nothing of a key in the message.
    const e = await start('b-').catch((x: unknown) => x as Error);
    expect(e).toBeInstanceOf(IdentityKeyError);
    expect(e.message).toMatch(/identity\.key/);
    expect(e.message).toMatch(/KRAMA_IDENTITY_KEY_PREVIOUS/);
    expect(e.message).not.toContain(A.toString('base64'));
    await expect(start('c-', B)).rejects.toBeInstanceOf(IdentityKeyError);

    const rotated = await start('d-', B, [A]);
    expect(rotated.identityKey).toMatchObject({
      state: 'rotated',
      resealed: { identity_connections: 1 },
    });
    await rotated.close();
    const after = await start('e-', B);
    expect(after.identityKey.state).toBe('matched');
    expect(
      (await after.identity.directory.connections('org_local').get('idp_rot'))?.clientSecret,
    ).toBe('kept-across-rotation');
    await after.close();
  });
});

/** Opens an embedded database (seconds): runs with KRAMA_SLOW_TESTS=1, as CI and releases do. */
describe.skipIf(process.env.KRAMA_SLOW_TESTS !== '1')('the identity file in the database', () => {
  it('writes its connections with references only, leaves unchanged ones alone and removes dropped ones', async () => {
    const o = await openPglite();
    opened.push(o);
    const storage = openIdentity(o, { home });
    const fromFile = (id: string, over = {}) =>
      sampleConnection(id, 'org_local', {
        source: 'config',
        clientSecret: `value-of-${id}`,
        credentialRef: { env: `SECRET_${id.toUpperCase()}` },
        ...over,
      });
    // An organisation's own connection, made through the API, is never touched by the file.
    await storage.directory
      .connections('org_local')
      .put(sampleConnection('idp_api', 'org_local', { clientSecret: 'api-secret' }));

    await syncIdentityFile(storage, [fromFile('idp_f1'), fromFile('idp_f2')]);
    const f1 = await storage.directory.connections('org_local').get('idp_f1');
    expect(f1).toMatchObject({ source: 'config', clientSecret: 'value-of-idp_f1' });
    // What the database holds, as a superuser or a backup sees it.
    const raw = JSON.stringify(await o.db.select().from(schema.identityConnections));
    expect(raw).not.toContain('value-of-idp_f1');
    expect(raw).not.toContain('api-secret');
    expect(raw).toContain('SECRET_IDP_F1');

    // The next start: f1 unchanged (left alone), f2 gone from the file.
    await syncIdentityFile(storage, [
      fromFile('idp_f1', { updatedAt: '2027-01-01T00:00:00.000Z' }),
    ]);
    const ids = (await storage.directory.connections('org_local').list()).map((c) => c.id);
    expect(ids.sort()).toEqual(['idp_api', 'idp_f1']);
    expect((await storage.directory.connections('org_local').get('idp_f1'))?.updatedAt).toBe(
      f1!.updatedAt,
    );
    // A changed one is written, keeping when it was first made.
    await syncIdentityFile(storage, [
      fromFile('idp_f1', { name: 'Renamed', updatedAt: '2027-01-02T00:00:00.000Z' }),
    ]);
    expect(await storage.directory.connections('org_local').get('idp_f1')).toMatchObject({
      name: 'Renamed',
      createdAt: f1!.createdAt,
    });
    // No file: no connection from a file.
    await syncIdentityFile(storage, []);
    expect((await storage.directory.connections('org_local').list()).map((c) => c.id)).toEqual([
      'idp_api',
    ]);
  });
});
