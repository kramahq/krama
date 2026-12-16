import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateKeyPair, sign } from '../src/update/minisign.js';
import { trustedCommentOf, type ReleaseManifest } from '../src/update/release.js';
import { Updater, type UpdateReport } from '../src/update/updater.js';
import { VersionStore } from '../src/update/versions.js';

const keys = generateKeyPair();
const exe = Buffer.from('runner 1.4.0');
const base = 'https://releases.test/download';

function world(o: { tamper?: boolean; version?: string; channel?: 'stable' | 'beta' } = {}) {
  const version = o.version ?? '1.4.0';
  const manifest: ReleaseManifest = {
    schema: 1,
    version,
    channel: o.channel ?? 'stable',
    files: {
      'linux-x64': {
        name: 'krama-linux-x64',
        sha256: createHash('sha256').update(exe).digest('hex'),
        size: exe.length,
      },
    },
  };
  const text = `${JSON.stringify(manifest)}\n`;
  const sig = sign(Buffer.from(text), keys.secret, trustedCommentOf(version, manifest.channel));
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    const f = `${base}/v${version}`;
    if (url === `${f}/release.json`) return new Response(text);
    if (url === `${f}/release.json.minisig`) return new Response(sig);
    if (url === `${f}/krama-linux-x64`)
      return new Response(new Uint8Array(o.tamper ? Buffer.from('runner 1.4.X') : exe));
    return new Response('no', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const store = new VersionStore(mkdtempSync(join(tmpdir(), 'krama-upd-')), 'linux');
  const reports: UpdateReport[] = [];
  const calls: string[] = [];
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const updater = new Updater({
    version: '1.2.0',
    store,
    client: async () => ({ fetch, base, key: keys.publicKey, target: 'linux-x64' }),
    report: (r) => reports.push(r),
    drain: async (ms) => (calls.push(`drain ${ms}`), 0),
    finish: () => (calls.push('finish'), finished()),
    check: async () => undefined,
    now: () => new Date('2026-12-16T09:00:00Z'),
    log: () => undefined,
  });
  return { updater, store, reports, calls, asked, done };
}
const req = (version: string, channel: 'stable' | 'beta' = 'stable') => ({
  version,
  channel,
  reason: 'recommended',
});

describe('a runner updating itself', () => {
  it('fetches, checks, unpacks beside the current version, drains and then finishes', async () => {
    const w = world();
    expect(await w.updater.available(req('1.4.0'))).toEqual({ state: 'accepted' });
    await w.done;
    expect(w.reports.map((r) => r.state)).toEqual(['downloading', 'draining']);
    expect(w.calls).toEqual(['drain 600000', 'finish']);
    expect(readFileSync(w.store.programOf('1.4.0'))).toEqual(exe);
    expect(existsSync(join(w.store.dirOf('1.4.0'), 'release.json.minisig'))).toBe(true);
    expect(await w.store.pending()).toMatchObject({ to: '1.4.0', from: '1.2.0' });
    // Everything came from the address built here, nothing else.
    expect(w.asked.every((u) => u.startsWith(`${base}/v1.4.0/`))).toBe(true);
  });

  it('never goes back, and never takes the version it already is', async () => {
    const w = world();
    expect((await w.updater.available(req('1.2.0'))).state).toBe('current');
    expect((await w.updater.available(req('1.1.0'))).state).toBe('current');
    expect((await w.updater.available(req('1.2.0-beta.1'))).state).toBe('current');
    expect(w.asked).toEqual([]);
  });

  it('declines what is not a version, another channel, and a version that failed here before', async () => {
    const w = world();
    expect((await w.updater.available(req('latest'))).state).toBe('declined');
    expect((await w.updater.available(req('1.4.0', 'beta'))).state).toBe('declined');
    await w.store.markBad('1.4.0');
    const bad = await w.updater.available(req('1.4.0'));
    expect(bad).toMatchObject({ state: 'declined' });
    expect(bad.detail).toMatch(/did not work/);
    expect(w.asked).toEqual([]);
  });

  it('follows the channel the server announced', async () => {
    const w = world({ version: '1.5.0-beta.1', channel: 'beta' });
    w.updater.notice({ channel: 'beta', mode: 'auto', belowMinimum: false });
    expect((await w.updater.available(req('1.5.0-beta.1', 'beta'))).state).toBe('accepted');
    await w.done;
  });

  it('keeps nothing and says it failed when the download is not what was signed', async () => {
    const w = world({ tamper: true });
    await w.updater.available(req('1.4.0'));
    for (let i = 0; i < 100 && w.reports.at(-1)?.state !== 'failed'; i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(w.reports.at(-1)).toMatchObject({ state: 'failed', version: '1.4.0' });
    expect(w.calls).toEqual([]);
    expect(await w.store.has('1.4.0')).toBe(false);
    expect(await w.store.pending()).toBeUndefined();
    expect(await w.store.list()).toEqual([]);
  });

  it('answers a repeated request for the same version without starting again', async () => {
    const w = world();
    await w.updater.available(req('1.4.0'));
    expect((await w.updater.available(req('1.4.0'))).state).toBe('accepted');
    expect((await w.updater.available(req('1.5.0'))).state).toBe('declined');
    await w.done;
    expect(w.asked.filter((u) => u.endsWith('release.json'))).toHaveLength(1);
  });
});
