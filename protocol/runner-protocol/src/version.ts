/**
 * Runner versions as releases name them (`1.4.0`, `1.5.0-beta.2`): semantic versioning without build metadata. The control
 * plane, the runner and the launcher all compare versions with these two functions, so "newer" means the same everywhere.
 */

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** The dot-separated parts after `-`, or none for a release. */
  pre: string[];
}

const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z][0-9A-Za-z.-]{0,31}))?$/;

/** `undefined` when the text is not a version of this shape. */
export function parseVersion(text: string): ParsedVersion | undefined {
  const m = VERSION.exec(text);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

export const isReleaseVersion = (text: string): boolean => parseVersion(text) !== undefined;

const numeric = /^\d+$/;

/**
 * Semantic-versioning precedence: negative when `a` is older than `b`, 0 when equal, positive when newer. A release is newer
 * than its own pre-releases. Throws `TypeError` when either is not a version (check with `parseVersion` first).
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new TypeError(`Not a version: ${!x ? a : b}`);
  for (const k of ['major', 'minor', 'patch'] as const) if (x[k] !== y[k]) return x[k] - y[k];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]!;
    const q = y.pre[i]!;
    if (p === q) continue;
    const pn = numeric.test(p);
    const qn = numeric.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** Whether `a` is strictly newer than `b`. */
export const isNewerVersion = (a: string, b: string): boolean => compareVersions(a, b) > 0;
