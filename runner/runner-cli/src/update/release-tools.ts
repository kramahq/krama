import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseVersion, type ReleaseChannel } from '@kramahq/runner-protocol';
import { parseSecretKey, sign, type SecretKey } from './minisign.js';
import {
  MANIFEST_FILE,
  SIGNATURE_FILE,
  parseManifest,
  trustedCommentOf,
  type ReleaseManifest,
} from './release.js';

/**
 * What the release pipeline does with the executables `scripts/package.mjs` made, and nothing else: list them in a manifest
 * (version, per target the file name and SHA-256), and sign the manifest and the SHA256SUMS list with the release key. The key
 * is read from the environment of the pipeline's job (`KRAMA_RELEASE_SIGNING_KEY`), never from a file of the repository.
 */

const EXECUTABLE = /^krama-([a-z0-9]+-[a-z0-9]+)(\.exe)?$/;

export async function buildManifest(
  dir: string,
  version: string,
  channel: ReleaseChannel,
  now: Date = new Date(),
): Promise<ReleaseManifest> {
  if (!parseVersion(version)) throw new Error(`"${version}" is not a version like 1.4.0`);
  // A pre-release tag belongs to the beta channel; a plain version to stable.
  const prerelease = parseVersion(version)!.pre.length > 0;
  if (prerelease !== (channel === 'beta'))
    throw new Error(
      prerelease
        ? `${version} is a pre-release: publish it on the beta channel`
        : `${version} is a release: publish it on the stable channel`,
    );
  const files: ReleaseManifest['files'] = {};
  for (const name of (await readdir(dir)).sort()) {
    const m = EXECUTABLE.exec(name);
    if (!m) continue;
    const bytes = await readFile(join(dir, name));
    files[m[1]!] = {
      name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: (await stat(join(dir, name))).size,
    };
  }
  if (!Object.keys(files).length) throw new Error(`No krama-<os>-<arch> files in ${dir}`);
  const manifest: ReleaseManifest = {
    schema: 1,
    version,
    channel,
    publishedAt: now.toISOString(),
    files,
  };
  parseManifest(JSON.stringify(manifest)); // what is written must be what a runner accepts
  return manifest;
}

export interface SignedRelease {
  manifestFile: string;
  signatureFile: string;
  sumsSignatureFile?: string;
}

/**
 * Writes `release.json` and its signature, and signs `SHA256SUMS` (which the install scripts check) if it is there. The
 * signature of each carries `krama release <version> <channel>` as its trusted comment, so a signed file cannot be passed off
 * as another release's.
 */
export async function signRelease(o: {
  dir: string;
  version: string;
  channel: ReleaseChannel;
  /** The secret key text, as the pipeline's secret store holds it. */
  key: string;
  now?: Date;
}): Promise<SignedRelease> {
  const key: SecretKey = parseSecretKey(o.key);
  const manifest = await buildManifest(o.dir, o.version, o.channel, o.now);
  const comment = trustedCommentOf(manifest.version, manifest.channel);
  const manifestFile = join(o.dir, MANIFEST_FILE);
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(manifestFile, text);
  const signatureFile = join(o.dir, SIGNATURE_FILE);
  await writeFile(signatureFile, sign(Buffer.from(text), key, comment));
  const out: SignedRelease = { manifestFile, signatureFile };
  const sums = join(o.dir, 'SHA256SUMS');
  try {
    const bytes = await readFile(sums);
    out.sumsSignatureFile = `${sums}.minisig`;
    await writeFile(out.sumsSignatureFile, sign(bytes, key, comment));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return out;
}
