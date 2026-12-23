import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { INPUTS_DIR, INPUTS_MANIFEST, type SpawnInput } from '@kramahq/runner-protocol';
import { RunnerError } from './errors.js';
import { WINDOWS_DEVICE } from './workspaces.js';

/** Where the bytes of an artifact come from: the control plane, through the link. Rejects with a `RunnerError`. */
export type FetchArtifact = (
  artifactId: string,
  signal?: AbortSignal,
) => Promise<AsyncIterable<Uint8Array>>;

export interface StageInputsOptions {
  /** The run's shared workspace directory on this machine. `inputs/` goes in it. */
  dir: string;
  files: readonly SpawnInput[];
  fetch: FetchArtifact;
  /** For the rules about names (tests). Default: this machine's. */
  platform?: NodeJS.Platform;
}

/** What `inputs/manifest.json` lists for each file: the same fields an agent sees from `attachments_list`. */
const entryOf = (f: SpawnInput) => ({
  id: f.artifactId,
  name: f.name,
  mediaType: f.mediaType,
  size: f.size,
  sha256: f.sha256,
  path: `${INPUTS_DIR}/${f.name}`,
});

/** One path segment this machine can hold, that is not the manifest. The control plane checked it; so does the runner. */
function checkName(name: string, windows: boolean): void {
  const bad =
    !name ||
    name.length > 255 ||
    /[/\\\0]/.test(name) ||
    name === '.' ||
    name === '..' ||
    name.toLowerCase() === INPUTS_MANIFEST ||
    (windows && (name.includes(':') || WINDOWS_DEVICE.test(name.replace(/[ .]+$/, ''))));
  if (bad)
    throw new RunnerError(
      'invalid_params',
      `"${name}" is not a file name this machine can use for an input.`,
    );
}

const locks = new Map<string, Promise<unknown>>();
/** One staging at a time per workspace: several agents of a run start together and share `inputs/`. */
async function exclusive<T>(key: string, job: () => Promise<T>): Promise<T> {
  const before = locks.get(key) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(job);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

/**
 * Puts the files a run was given into `<dir>/inputs/` and writes `inputs/manifest.json` (ADR-0034, `spawn.inputs`).
 * Each file is fetched by reference through the link and kept only if its size and sha256 are what the spawn said; it is
 * written under a temporary name, made read-only and renamed into place, so an agent never sees a part of it. A file that
 * is already there with the right size is left alone (it was checked when it was written, and is read-only), which makes repeating
 * it (a restart, a recovered run) cheap and harmless.
 */
export function stageInputs(o: StageInputsOptions): Promise<void> {
  if (o.files.length === 0) return Promise.resolve();
  return exclusive(o.dir, () => stage(o));
}

async function stage(o: StageInputsOptions): Promise<void> {
  const windows = (o.platform ?? process.platform) === 'win32';
  for (const f of o.files) checkName(f.name, windows);
  const names = new Set<string>();
  for (const f of o.files) {
    const key = windows ? f.name.toLowerCase() : f.name;
    if (names.has(key))
      throw new RunnerError('invalid_params', `Two inputs are named "${f.name}".`);
    names.add(key);
  }
  const dir = join(o.dir, INPUTS_DIR);
  await mkdir(dir, { recursive: true });
  const manifestPath = join(dir, INPUTS_MANIFEST);

  for (const f of o.files) {
    const dest = join(dir, f.name);
    const have = await stat(dest).catch(() => undefined);
    if (have?.isFile() && have.size === f.size) continue;
    await fetchInto(o.fetch, f, dest);
  }

  const text = `${JSON.stringify({ attachments: o.files.map(entryOf) }, null, 2)}\n`;
  if ((await readFile(manifestPath, 'utf8').catch(() => undefined)) === text) return;
  const tmp = `${manifestPath}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, manifestPath);
}

async function fetchInto(fetch: FetchArtifact, f: SpawnInput, dest: string): Promise<void> {
  const part = `${dest}.${randomUUID()}.part`;
  const hash = createHash('sha256');
  let size = 0;
  const out = createWriteStream(part, { flags: 'wx' });
  const failed = new Promise<never>((_, reject) => out.once('error', reject));
  failed.catch(() => undefined);
  try {
    for await (const chunk of await fetch(f.artifactId)) {
      size += chunk.length;
      if (size > f.size)
        throw new RunnerError(
          'digest_mismatch',
          `${f.name} is larger than the ${f.size} bytes it should be.`,
        );
      hash.update(chunk);
      if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
    }
    out.end();
    await Promise.race([once(out, 'close'), failed]);
    if (size !== f.size || hash.digest('hex') !== f.sha256)
      throw new RunnerError(
        'digest_mismatch',
        `${f.name} does not match the size and checksum it was given.`,
      );
    await chmod(part, 0o444);
    // A read-only copy from an earlier fetch would stop the rename on Windows.
    await chmod(dest, 0o666).catch(() => undefined);
    await rename(part, dest);
  } catch (e) {
    // The file may still be being opened: removed before that, it would be made afterwards and stay.
    if (!out.closed) {
      const closed = new Promise<void>((resolve) => out.once('close', resolve));
      out.destroy();
      await closed;
    }
    await rm(part, { force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
}
