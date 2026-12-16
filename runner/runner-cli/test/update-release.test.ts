import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateKeyPair, sign } from '../src/update/minisign.js';
import {
  RELEASE_BASE,
  ReleaseError,
  downloadExecutable,
  fetchManifest,
  releaseBaseOf,
  releaseFolder,
  targetName,
  trustedCommentOf,
  type ReleaseClient,
  type ReleaseManifest,
} from '../src/update/release.js';

const keys = generateKeyPair();
const exe = Buffer.from('the new runner, 1.4.0');
const manifestOf = (over: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
  schema: 1,
  version: '1.4.0',
  channel: 'stable',
  files: {
    'linux-x64': {
      name: 'krama-linux-x64',
      sha256: createHash('sha256').update(exe).digest('hex'),
      size: exe.length,
    },
  },
  ...over,
});

/** A release host in memory: which files exist at which address, and what was asked for. */
function host(files: Record<string, Buffer | string>) {
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    const body = files[url];
    if (body === undefined) return new Response('no', { status: 404 });
    return new Response(typeof body === 'string' ? body : new Uint8Array(body), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, asked };
}
const client = (h: { fetch: typeof globalThis.fetch }, key = keys.publicKey): ReleaseClient => ({
  fetch: h.fetch,
  base: 'https://releases.test/download',
  key,
  target: 'linux-x64',
});
const signed = (m: ReleaseManifest, comment = trustedCommentOf(m.version, m.channel)) => {
  const text = `${JSON.stringify(m)}\n`;
  return { text, sig: sign(Buffer.from(text), keys.secret, comment) };
};
const folder = 'https://releases.test/download/v1.4.0';

describe('where a release comes from', () => {
  it('is built from the fixed release host and a version, never from anything else', () => {
    expect(releaseFolder(RELEASE_BASE, '1.4.0')).toBe(
      'https://github.com/kramahq/krama/releases/download/v1.4.0',
    );
    expect(() => releaseFolder(RELEASE_BASE, '1.4.0/../../x')).toThrow(ReleaseError);
    expect(() => releaseFolder(RELEASE_BASE, 'latest')).toThrow(/not a version/);
    expect(() => releaseFolder('http://evil.test', '1.4.0')).toThrow(/https/);
    expect(releaseFolder('http://127.0.0.1:9/releases', '1.4.0')).toBe(
      'http://127.0.0.1:9/releases/v1.4.0',
    );
  });

  it('can be moved only by this machine`s own environment', () => {
    expect(releaseBaseOf({})).toBe(RELEASE_BASE);
    expect(releaseBaseOf({ KRAMA_RELEASE_BASE: 'https://mirror.corp/krama' })).toBe(
      'https://mirror.corp/krama',
    );
  });

  it('names this machine`s build', () => {
    expect(targetName('win32', 'x64')).toBe('win-x64');
    expect(targetName('darwin', 'arm64')).toBe('macos-arm64');
    expect(targetName('linux', 'x64')).toBe('linux-x64');
    expect(targetName('freebsd', 'x64')).toBeUndefined();
    expect(targetName('linux', 'ia32')).toBeUndefined();
  });
});

describe('the signed manifest', () => {
  it('is accepted when the release key signed it for this version and channel', async () => {
    const { text, sig } = signed(manifestOf());
    const h = host({ [`${folder}/release.json`]: text, [`${folder}/release.json.minisig`]: sig });
    const got = await fetchManifest(client(h), '1.4.0', 'stable');
    expect(got.manifest.version).toBe('1.4.0');
    expect(h.asked).toEqual([`${folder}/release.json`, `${folder}/release.json.minisig`]);
  });

  it('is refused when another key signed it, even a well-formed one', async () => {
    const { text, sig } = signed(manifestOf());
    const h = host({ [`${folder}/release.json`]: text, [`${folder}/release.json.minisig`]: sig });
    await expect(
      fetchManifest(client(h, generateKeyPair().publicKey), '1.4.0', 'stable'),
    ).rejects.toMatchObject({ kind: 'signature' });
  });

  it('is refused when it was changed after signing', async () => {
    const { text, sig } = signed(manifestOf());
    const h = host({
      [`${folder}/release.json`]: text.replace('stable', 'stable '),
      [`${folder}/release.json.minisig`]: sig,
    });
    await expect(fetchManifest(client(h), '1.4.0', 'stable')).rejects.toMatchObject({
      kind: 'signature',
    });
  });

  it('is refused when a manifest of another version is served at this version`s address', async () => {
    const older = signed(manifestOf({ version: '1.3.0' }));
    const h = host({
      [`${folder}/release.json`]: older.text,
      [`${folder}/release.json.minisig`]: older.sig,
    });
    await expect(fetchManifest(client(h), '1.4.0', 'stable')).rejects.toThrow(/not 1\.4\.0/);
  });

  it('is refused when its signature says it is for another release', async () => {
    const { text, sig } = signed(manifestOf(), 'krama release 1.3.0 stable');
    const h = host({ [`${folder}/release.json`]: text, [`${folder}/release.json.minisig`]: sig });
    await expect(fetchManifest(client(h), '1.4.0', 'stable')).rejects.toMatchObject({
      kind: 'signature',
    });
  });

  it('is refused on the wrong channel, and when the program has no key', async () => {
    const beta = signed(manifestOf({ version: '1.4.0', channel: 'beta' }));
    const h = host({
      [`${folder}/release.json`]: beta.text,
      [`${folder}/release.json.minisig`]: beta.sig,
    });
    await expect(fetchManifest(client(h), '1.4.0', 'stable')).rejects.toThrow(/beta release/);
    await expect(
      fetchManifest({ ...client(h), key: undefined }, '1.4.0', 'beta'),
    ).rejects.toMatchObject({
      kind: 'no_key',
    });
  });

  it('says it could not be found, or the host could not be reached', async () => {
    await expect(fetchManifest(client(host({})), '1.4.0', 'stable')).rejects.toThrow(/not found/);
    const down = { fetch: (async () => Promise.reject(new Error('ECONNREFUSED'))) as never };
    await expect(fetchManifest(client(down), '1.4.0', 'stable')).rejects.toMatchObject({
      kind: 'unreachable',
    });
  });
});

describe('the program', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krama-dl-'));

  it('is kept only when its size and SHA-256 are the manifest`s', async () => {
    const h = host({ [`${folder}/krama-linux-x64`]: exe });
    const dest = join(dir, 'ok', 'krama');
    await downloadExecutable(client(h), manifestOf(), dest);
    expect(readFileSync(dest)).toEqual(exe);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('is discarded when it is not what was signed', async () => {
    const h = host({ [`${folder}/krama-linux-x64`]: Buffer.from('the new runner, 1.4.X') });
    const dest = join(dir, 'bad', 'krama');
    await expect(downloadExecutable(client(h), manifestOf(), dest)).rejects.toMatchObject({
      kind: 'signature',
    });
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('is cut off when it is longer than the manifest says', async () => {
    const h = host({ [`${folder}/krama-linux-x64`]: Buffer.concat([exe, exe]) });
    const dest = join(dir, 'long', 'krama');
    await expect(downloadExecutable(client(h), manifestOf(), dest)).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
  });

  it('needs a build for this machine', async () => {
    await expect(
      downloadExecutable(
        { ...client(host({})), target: 'win-arm64' },
        manifestOf(),
        join(dir, 'x'),
      ),
    ).rejects.toThrow(/no build for win-arm64/);
  });
});
