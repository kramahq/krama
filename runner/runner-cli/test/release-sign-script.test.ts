import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePublicKey, verifySignature } from '../src/update/minisign.js';

const script = join(__dirname, '..', 'scripts', 'release-sign.mjs');
const node = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, KRAMA_RELEASE_SIGNING_KEY: '', ...env },
  });

describe('scripts/release-sign.mjs', () => {
  it('makes a key, signs a release with the key from the environment, and prints what publishing would run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama-sign-'));
    const out = node(['keygen', '--public-out', join(dir, 'release-key.pub')]);
    const secret = /krama-minisign-secret:\S+/.exec(out)![0];
    // The secret is shown, not written to a file.
    expect(existsSync(join(dir, 'release-key.pub'))).toBe(true);
    expect(readFileSync(join(dir, 'release-key.pub'), 'utf8')).not.toContain(
      'krama-minisign-secret',
    );

    writeFileSync(join(dir, 'krama-linux-x64'), 'binary');
    writeFileSync(join(dir, 'SHA256SUMS'), 'x  krama-linux-x64\n');
    expect(() => node(['sign', '--dir', dir, '--version', '1.4.0'])).toThrow(
      /KRAMA_RELEASE_SIGNING_KEY/,
    );
    node(['sign', '--dir', dir, '--version', '1.4.0'], { KRAMA_RELEASE_SIGNING_KEY: secret });

    const key = parsePublicKey(readFileSync(join(dir, 'release-key.pub'), 'utf8'));
    const manifest = readFileSync(join(dir, 'release.json'));
    expect(
      verifySignature(manifest, readFileSync(join(dir, 'release.json.minisig'), 'utf8'), key)
        .trustedComment,
    ).toBe('krama release 1.4.0 stable');
    expect(existsSync(join(dir, 'SHA256SUMS.minisig'))).toBe(true);

    const plan = node(['publish', '--dir', dir, '--version', '1.4.0', '--dry-run']);
    expect(plan).toContain('gh release create v1.4.0');
    expect(plan).toContain('release.json.minisig');
    expect(plan).not.toContain('--prerelease');
    expect(plan).not.toContain(secret);
  });

  it('will not publish what is not signed, and publishes a pre-release as one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama-sign-'));
    writeFileSync(join(dir, 'krama-linux-x64'), 'binary');
    expect(() => node(['publish', '--dir', dir, '--version', '1.4.0', '--dry-run'])).toThrow(
      /run "sign" first/,
    );
    const { secret } = {
      secret: /krama-minisign-secret:\S+/.exec(
        node(['keygen', '--public-out', join(dir, 'p.pub')]),
      )![0],
    };
    node(['sign', '--dir', dir, '--version', '1.5.0-beta.1'], {
      KRAMA_RELEASE_SIGNING_KEY: secret,
    });
    expect(node(['publish', '--dir', dir, '--version', '1.5.0-beta.1', '--dry-run'])).toContain(
      '--prerelease',
    );
  });
});
