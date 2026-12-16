import { createHash, createPrivateKey, sign as edSign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SignatureError,
  formatPublicKey,
  formatSecretKey,
  generateKeyPair,
  parsePublicKey,
  parseSecretKey,
  sign,
  verifySignature,
} from '../src/update/minisign.js';
import { buildManifest, signRelease } from '../src/update/release-tools.js';
import { parseManifest, trustedCommentOf } from '../src/update/release.js';

const msg = Buffer.from('{"schema":1}\n');

describe('minisign signatures', () => {
  const { secret, publicKey } = generateKeyPair();

  it('verifies what it signed, and returns the trusted comment', () => {
    const sig = sign(msg, secret, 'krama release 1.4.0 stable');
    expect(verifySignature(msg, sig, publicKey)).toEqual({
      trustedComment: 'krama release 1.4.0 stable',
    });
  });

  it('writes the format minisign reads: two comment lines and two base64 lines', () => {
    const sig = sign(msg, secret, 'c').split('\n');
    expect(sig[0]).toMatch(/^untrusted comment: /);
    expect(Buffer.from(sig[1]!, 'base64')).toHaveLength(74);
    expect(Buffer.from(sig[1]!, 'base64').subarray(0, 2).toString()).toBe('ED');
    expect(sig[2]).toBe('trusted comment: c');
    expect(Buffer.from(sig[3]!, 'base64')).toHaveLength(64);
    const pub = formatPublicKey(publicKey).trim().split('\n');
    expect(Buffer.from(pub[1]!, 'base64')).toHaveLength(42);
    expect(parsePublicKey(pub[1]!).raw.equals(publicKey.raw)).toBe(true);
    expect(parsePublicKey(formatPublicKey(publicKey)).keyId.equals(publicKey.keyId)).toBe(true);
  });

  it('refuses a changed file, a changed comment, another key and a damaged signature', () => {
    const sig = sign(msg, secret, 'krama release 1.4.0 stable');
    expect(() => verifySignature(Buffer.from('{"schema":2}\n'), sig, publicKey)).toThrow(
      /does not match the file/,
    );
    expect(() =>
      verifySignature(msg, sig.replace('1.4.0 stable', '9.9.9 stable'), publicKey),
    ).toThrow(/comment/);
    const other = generateKeyPair();
    expect(() => verifySignature(msg, sig, other.publicKey)).toThrow(/different key/);
    // Same key id, different key: the signature does not verify.
    expect(() =>
      verifySignature(msg, sig, { keyId: publicKey.keyId, raw: other.publicKey.raw }),
    ).toThrow(SignatureError);
    expect(() => verifySignature(msg, 'not a signature', publicKey)).toThrow(/not a minisign/);
    expect(() => parsePublicKey('hello')).toThrow(/not a minisign/);
  });

  it('also reads the older form that signs the file itself ("Ed")', () => {
    // Made here by hand, the way minisign without --prehash does.
    const priv = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secret.seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const sig = edSign(null, msg, priv);
    const global = edSign(null, Buffer.concat([sig, Buffer.from('legacy')]), priv);
    const text = `untrusted comment: x\n${Buffer.concat([Buffer.from('Ed'), secret.keyId, sig]).toString('base64')}\ntrusted comment: legacy\n${global.toString('base64')}\n`;
    expect(verifySignature(msg, text, publicKey).trustedComment).toBe('legacy');
  });

  it('keeps the secret key in one environment-variable value', () => {
    const text = formatSecretKey(secret);
    expect(text.startsWith('krama-minisign-secret:')).toBe(true);
    expect(parseSecretKey(text).seed.equals(secret.seed)).toBe(true);
    expect(() => parseSecretKey('hunter2')).toThrow(/signing key/);
  });
});

describe('the release pipeline step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krama-release-'));
  writeFileSync(join(dir, 'krama-linux-x64'), 'linux build');
  writeFileSync(join(dir, 'krama-win-x64.exe'), 'windows build');
  writeFileSync(join(dir, 'README.txt'), 'not a release file');
  const sums = ['a  krama-linux-x64', 'b  krama-win-x64.exe'].join('\n') + '\n';
  writeFileSync(join(dir, 'SHA256SUMS'), sums);
  const { secret, publicKey } = generateKeyPair();

  it('lists every executable with its SHA-256 and signs the manifest and the checksum list', async () => {
    const out = await signRelease({
      dir,
      version: '1.4.0',
      channel: 'stable',
      key: formatSecretKey(secret),
      now: new Date('2026-12-16T09:00:00Z'),
    });
    const manifestText = readFileSync(out.manifestFile, 'utf8');
    const manifest = parseManifest(manifestText);
    expect(manifest).toMatchObject({ version: '1.4.0', channel: 'stable' });
    expect(Object.keys(manifest.files)).toEqual(['linux-x64', 'win-x64']);
    expect(manifest.files['linux-x64']).toEqual({
      name: 'krama-linux-x64',
      sha256: createHash('sha256').update('linux build').digest('hex'),
      size: 11,
    });
    const comment = trustedCommentOf('1.4.0', 'stable');
    expect(
      verifySignature(Buffer.from(manifestText), readFileSync(out.signatureFile, 'utf8'), publicKey)
        .trustedComment,
    ).toBe(comment);
    expect(
      verifySignature(Buffer.from(sums), readFileSync(out.sumsSignatureFile!, 'utf8'), publicKey)
        .trustedComment,
    ).toBe(comment);
  });

  it('keeps pre-releases on the beta channel and releases on stable', async () => {
    await expect(buildManifest(dir, '1.5.0-beta.1', 'stable')).rejects.toThrow(/beta channel/);
    await expect(buildManifest(dir, '1.5.0', 'beta')).rejects.toThrow(/stable channel/);
    expect((await buildManifest(dir, '1.5.0-beta.1', 'beta')).channel).toBe('beta');
    await expect(buildManifest(dir, 'latest', 'stable')).rejects.toThrow(/not a version/);
  });

  it('refuses to sign with something that is not a release key', async () => {
    await expect(
      signRelease({ dir, version: '1.4.0', channel: 'stable', key: 'hunter2' }),
    ).rejects.toThrow(/signing key/);
  });
});
