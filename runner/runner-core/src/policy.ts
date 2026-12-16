import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { RunnerError } from './errors.js';

/**
 * What this machine allows, whatever the control plane asks (ADR-0035, "Trust on the user's machine"). Only the
 * enforcement points are here; the policy file the control plane cannot change, and consent by digest, come later.
 */
export interface LocalPolicy {
  /** Backends the runner may start. Absent: every backend it knows. */
  allowedBackends?: readonly string[];
  /** Directories agents may work in or be started from. Absent: anywhere. */
  workspaceRoots?: readonly string[];
}

/** Checks requests against the local policy. Each check throws a `RunnerError` with `policy_denied`. */
export class PolicyGate {
  private rootsOf: { list: readonly string[]; real: string[] } | undefined;

  /** `policy` may be a function: the runner's policy file can change while it runs, and each check reads it afresh. */
  constructor(
    private readonly source: LocalPolicy | (() => LocalPolicy) = {},
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  get policy(): LocalPolicy {
    return typeof this.source === 'function' ? this.source() : this.source;
  }

  private get roots(): string[] | undefined {
    const list = this.policy.workspaceRoots;
    if (!list) return undefined;
    if (this.rootsOf?.list !== list) this.rootsOf = { list, real: list.map((r) => real(r)) };
    return this.rootsOf.real;
  }

  checkBackend(backend: string): void {
    const allowed = this.policy.allowedBackends;
    if (allowed && !allowed.includes(backend))
      throw new RunnerError(
        'policy_denied',
        `This machine does not allow the backend "${backend}" (allowed: ${allowed.join(', ') || 'none'}).`,
      );
  }

  /** `path` must be one of the allowed roots or inside one. Links are followed first, so one cannot lead outside. */
  checkPath(path: string, what: string): void {
    const roots = this.roots;
    if (!roots) return;
    const p = real(path);
    const fold = (s: string) => (this.platform === 'win32' ? s.toLowerCase() : s);
    const inside = roots.some((root) => {
      const rel = relative(fold(root), fold(p));
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!inside)
      throw new RunnerError(
        'policy_denied',
        `This machine does not allow ${what} at ${p}: it is outside the allowed folders.`,
      );
  }
}

/**
 * The real path. For a path that does not exist yet, the real path of its nearest existing parent with the rest added
 * back, so links and aliases in the parents are followed too (macOS `/var` → `/private/var`, Windows 8.3 short names).
 */
function real(path: string): string {
  const abs = resolve(path);
  const rest: string[] = [];
  let dir = abs;
  for (;;) {
    try {
      return join(realpathSync.native(dir), ...rest);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(basename(dir));
      dir = parent;
    }
  }
}
