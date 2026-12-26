import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeRemote } from '@kramahq/git';
import { PACK_FILE } from '@kramahq/pack';

/**
 * The official source (docs/official-source-design.md): the one open repository the reviewed agents and the built-in
 * packs are kept in, at one pinned commit. Both resolve from it and from nowhere else. Only its owner changes it, through
 * reviewed pull requests; anyone may fork it and point their own Krama at the fork.
 */
export interface OfficialSource {
  url: string;
  /** A full commit SHA. Never a branch: an update is a person moving the pin. */
  sha: string;
}

/** The upstream repository. */
export const OFFICIAL_SOURCE_URL = 'https://github.com/kramahq/krama-packs.git';
/** The commit of it this release was built against. Moving it is how the owner ships new reviewed agents and packs. */
export const OFFICIAL_SOURCE_SHA = '49f0ef9dfd8aae6fab2edc487d7a2a5e153bb831';

export const DEFAULT_OFFICIAL_SOURCE: OfficialSource = {
  url: OFFICIAL_SOURCE_URL,
  sha: OFFICIAL_SOURCE_SHA,
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Why an address or a commit cannot be the official source, or nothing when it can. */
export function officialSourceProblem(s: { url: string; sha: string }): string | undefined {
  const url = s.url.trim();
  if (!url || /\s/.test(url)) return 'The official source needs the address of a git repository.';
  const scp = /^[^@/\s:]+@[^:/\s]+:[^\s]+$/.test(url) && !url.includes('://');
  if (!scp) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return `The official source "${url}" is not an address: use https://, ssh://, git@host:path or file://.`;
    }
    if (!['https:', 'ssh:', 'file:'].includes(parsed.protocol))
      return `The official source "${url}" is not an address Krama reads from: use https://, ssh://, git@host:path or file://.`;
    if (parsed.password) return 'The address of the official source holds a password. Take it out.';
  }
  if (!FULL_SHA.test(s.sha))
    return `The official source is pinned to a full commit (40 hexadecimal characters), not "${s.sha}": a branch or a tag would let it move without anyone moving the pin.`;
  return undefined;
}

/** `host/owner/repo` of an address, as sources are compared. A `file://` address is compared by its path. */
const same = (a: string, b: string): boolean => normalizeRemote(a) === normalizeRemote(b);

/**
 * Whether an address is one Krama must never write to: the official source this server is configured with and the
 * upstream repository, whichever is the official source. Anyone may read them; their owner changes them through reviewed
 * pull requests, and an app that pushed there would be a second way in.
 */
export function isReadOnlySource(url: string, official: OfficialSource | undefined): boolean {
  return same(url, OFFICIAL_SOURCE_URL) || (!!official && same(url, official.url));
}

/** Words for a person who tried to make the official source a place to write to. */
export const readOnlyReason = (url: string): string =>
  `${normalizeRemote(url)} is the official source of reviewed agents and packs. Krama only reads it; it changes through reviewed pull requests there. Fork it, or use a repository of your own.`;

/** Whether a pack's source is the official repository (any commit of it). */
export const isOfficialUrl = (url: string, official: OfficialSource | undefined): boolean =>
  !!official && same(url, official.url);

/**
 * The packs of a checkout of the official source: every top-level directory that holds a `krama-pack.yaml`, by name, in
 * order. No index file: a listing cannot drift from what is there.
 */
export async function discoverPacks(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const file = await stat(join(root, e.name, PACK_FILE)).catch(() => undefined);
    if (file?.isFile()) out.push(e.name);
  }
  return out.sort((a, b) => a.localeCompare(b));
}
