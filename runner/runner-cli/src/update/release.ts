import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseVersion, type ReleaseChannel } from '@kramahq/runner-protocol';
import { verifySignature, type PublicKey } from './minisign.js';

/**
 * Where a runner fetches releases from, and how it checks them (spec 5a.6). The control plane names a version and nothing
 * else: the address is built here, from a fixed release host, so a server cannot point a runner at a file of its choosing.
 * What is fetched is the signed manifest of that version; the signature is checked against the key built into the runner,
 * then the file for this platform against the manifest's SHA-256.
 */

/** The release host. A release `1.4.0` is at `<base>/v1.4.0/`. */
export const RELEASE_BASE = 'https://github.com/kramahq/krama/releases/download';

/** The names of the files of one release folder. */
export const MANIFEST_FILE = 'release.json';
export const SIGNATURE_FILE = 'release.json.minisig';

/** The largest executable a runner downloads (a Node single-executable application is ~100 MB). */
export const MAX_EXECUTABLE_BYTES = 400 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

export class ReleaseError extends Error {
  override name = 'ReleaseError';
  constructor(
    message: string,
    /** `signature`: the manifest is not what the release key signed: stop and say so. `unreachable`: try again later. */
    readonly kind: 'signature' | 'unreachable' | 'invalid' | 'no_key' = 'invalid',
  ) {
    super(message);
  }
}

/** `linux-x64`, `macos-arm64`, `win-x64`: the names the packaging script and the installers use. */
export function targetName(platform: NodeJS.Platform, arch: string): string | undefined {
  const os = { win32: 'win', linux: 'linux', darwin: 'macos' }[platform as 'win32'];
  const cpu = { x64: 'x64', arm64: 'arm64' }[arch as 'x64'];
  return os && cpu ? `${os}-${cpu}` : undefined;
}

export const executableName = (target: string): string =>
  `krama-${target}${target.startsWith('win') ? '.exe' : ''}`;

/** The folder of a release. The base is the fixed host unless this machine's own environment says otherwise. */
export function releaseFolder(base: string, version: string): string {
  if (!parseVersion(version)) throw new ReleaseError(`"${version}" is not a version`);
  const b = base.replace(/\/+$/, '');
  const u = new URL(b);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
    throw new ReleaseError('The release address must be https');
  return `${b}/v${version}`;
}

/**
 * The release base: fixed. The one way to change it is this machine's own environment (`KRAMA_RELEASE_BASE`, for a mirror
 * inside a company or for tests); a server cannot set it, and whatever it serves must still carry the release key's
 * signature.
 */
export const releaseBaseOf = (env: NodeJS.ProcessEnv): string =>
  env['KRAMA_RELEASE_BASE']?.trim() || RELEASE_BASE;

export interface ReleaseFile {
  name: string;
  sha256: string;
  size: number;
}

export interface ReleaseManifest {
  schema: 1;
  version: string;
  channel: ReleaseChannel;
  publishedAt?: string;
  /** By target (`linux-x64`). */
  files: Record<string, ReleaseFile>;
}

const SHA = /^[0-9a-f]{64}$/;
const FILE_NAME = /^krama-[a-z0-9]+-[a-z0-9]+(\.exe)?$/;

/** Reads a manifest, with every field checked: a signed manifest is still read as untrusted text. */
export function parseManifest(text: string): ReleaseManifest {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    throw new ReleaseError('The release manifest is not JSON');
  }
  const o = m as Partial<ReleaseManifest> | null;
  if (!o || typeof o !== 'object' || o.schema !== 1)
    throw new ReleaseError('The release manifest is of a kind this runner does not know');
  if (typeof o.version !== 'string' || !parseVersion(o.version))
    throw new ReleaseError('The release manifest has no valid version');
  if (o.channel !== 'stable' && o.channel !== 'beta')
    throw new ReleaseError('The release manifest has no valid channel');
  if (!o.files || typeof o.files !== 'object')
    throw new ReleaseError('The release manifest lists no files');
  const files: Record<string, ReleaseFile> = {};
  for (const [target, f] of Object.entries(o.files)) {
    const file = f as Partial<ReleaseFile>;
    if (
      !/^[a-z0-9]+-[a-z0-9]+$/.test(target) ||
      typeof file?.name !== 'string' ||
      !FILE_NAME.test(file.name) ||
      typeof file.sha256 !== 'string' ||
      !SHA.test(file.sha256) ||
      !Number.isInteger(file.size) ||
      (file.size as number) <= 0 ||
      (file.size as number) > MAX_EXECUTABLE_BYTES
    )
      throw new ReleaseError(`The release manifest entry for ${target} is not valid`);
    files[target] = { name: file.name, sha256: file.sha256, size: file.size as number };
  }
  return {
    schema: 1,
    version: o.version,
    channel: o.channel,
    ...(typeof o.publishedAt === 'string' ? { publishedAt: o.publishedAt } : {}),
    files,
  };
}

/** What a signature of a manifest says, so it cannot be moved to another version or channel. */
export const trustedCommentOf = (version: string, channel: string): string =>
  `krama release ${version} ${channel}`;

export interface ReleaseClient {
  fetch: typeof fetch;
  base: string;
  /** `undefined`: no key is built in, so nothing can be verified. */
  key: PublicKey | undefined;
  /** The target of this machine (`targetName`). */
  target: string;
}

async function get(c: ReleaseClient, url: string, max: number): Promise<Buffer> {
  let res: Response;
  try {
    res = await c.fetch(url, { redirect: 'follow' });
  } catch (e) {
    throw new ReleaseError(
      `Could not reach the release host: ${(e as Error).message}`,
      'unreachable',
    );
  }
  if (!res.ok)
    throw new ReleaseError(
      res.status === 404
        ? `Release file not found (${url})`
        : `The release host answered ${res.status}`,
      res.status === 404 ? 'invalid' : 'unreachable',
    );
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > max) throw new ReleaseError('The release file is larger than allowed');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > max) throw new ReleaseError('The release file is larger than allowed');
  return bytes;
}

/**
 * Fetches the manifest of `version` and checks it: signed by the release key, for this version, on this channel. The
 * signature is checked before anything in the manifest is read.
 */
export async function fetchManifest(
  c: ReleaseClient,
  version: string,
  channel: ReleaseChannel | undefined,
): Promise<{ manifest: ReleaseManifest; bytes: Buffer; signature: string }> {
  if (!c.key)
    throw new ReleaseError(
      'This build of the runner has no release key, so it cannot check an update',
      'no_key',
    );
  const folder = releaseFolder(c.base, version);
  const bytes = await get(c, `${folder}/${MANIFEST_FILE}`, MAX_MANIFEST_BYTES);
  const signature = (await get(c, `${folder}/${SIGNATURE_FILE}`, 4096)).toString('utf8');
  let comment: string;
  try {
    comment = verifySignature(bytes, signature, c.key).trustedComment;
  } catch (e) {
    throw new ReleaseError((e as Error).message, 'signature');
  }
  const manifest = parseManifest(bytes.toString('utf8'));
  if (manifest.version !== version)
    throw new ReleaseError(`The manifest is for ${manifest.version}, not ${version}`, 'signature');
  if (channel && manifest.channel !== channel)
    throw new ReleaseError(`${version} is a ${manifest.channel} release, not ${channel}`);
  if (comment !== trustedCommentOf(manifest.version, manifest.channel))
    throw new ReleaseError('The signature was made for another release', 'signature');
  return { manifest, bytes, signature };
}

/**
 * Downloads the executable for this machine to `dest`, never to a name another file could have: written beside it first and
 * renamed once the size and SHA-256 of the manifest match. Nothing is run here.
 */
export async function downloadExecutable(
  c: ReleaseClient,
  manifest: ReleaseManifest,
  dest: string,
): Promise<void> {
  const file = manifest.files[c.target];
  if (!file) throw new ReleaseError(`${manifest.version} has no build for ${c.target}`);
  const url = `${releaseFolder(c.base, manifest.version)}/${file.name}`;
  let res: Response;
  try {
    res = await c.fetch(url, { redirect: 'follow' });
  } catch (e) {
    throw new ReleaseError(
      `Could not reach the release host: ${(e as Error).message}`,
      'unreachable',
    );
  }
  if (!res.ok || !res.body)
    throw new ReleaseError(
      `The release host answered ${res.status} for the program`,
      'unreachable',
    );
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const hash = createHash('sha256');
  let size = 0;
  try {
    const counted = Readable.fromWeb(res.body as never);
    counted.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > file.size)
        counted.destroy(new ReleaseError('The download is larger than the manifest says'));
      hash.update(chunk);
    });
    await pipeline(counted, createWriteStream(part, { mode: 0o700 }));
    if (size !== file.size || hash.digest('hex') !== file.sha256)
      throw new ReleaseError(
        'The download does not match the signed checksum; it was discarded',
        'signature',
      );
    await chmod(part, 0o755);
    await rename(part, dest);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}
