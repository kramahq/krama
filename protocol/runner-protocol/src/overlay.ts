import { AGENT_FILE_BLOCKS } from './agent-files.js';
import { CONFIG_EXEC_KEYS, findExecLike, type Violation } from './invariants.js';

/**
 * What a spawn's `overlay.config` may set (owner decision, 2026-12-16; PROTOCOL.md 8.1). Two lists, checked on both ends:
 *
 * - **The deny-list** (`CONFIG_EXEC_KEYS`, stdio transports) is always enforced. Nothing can allow a program, its
 *   arguments, its environment or working directory, a tool server started as a child process, or an agent's own
 *   instruction and skill files (`workspace`, `memory`), which belong to its bundle.
 * - **The allow-list** names the configuration keys an overlay may set, as dotted paths (`events`, `subAgents`,
 *   `mcp.krama`). `*` allows everything that is not denied, and is the default. An organisation's policy or a runner's
 *   local policy may narrow it; when several apply, the narrowest wins (`narrowOverlayAllow`). `*` never overrides the
 *   deny-list.
 */

/** Everything that is not on the deny-list. */
export const OVERLAY_ALLOW_ALL: readonly string[] = Object.freeze(['*']);

const covers = (entry: string, path: string): boolean =>
  entry === '*' || path === entry || path.startsWith(`${entry}.`);

/** Whether `path` (a dotted key path in the config) may be set under `allow`. */
export function overlayKeyAllowed(path: string, allow: readonly string[]): boolean {
  return allow.some((e) => covers(e, path));
}

/**
 * The places in an overlay config that break the deny-list (always) or fall outside the allow-list. Each violation
 * names the shallowest refused key, so `{ a: { b: 1, c: 2 } }` under allow `['x']` gives one violation at `a`.
 */
export function overlayConfigViolations(
  config: unknown,
  allow: readonly string[] = OVERLAY_ALLOW_ALL,
): Violation[] {
  const out: Violation[] = [];
  for (const path of findExecLike(config, CONFIG_EXEC_KEYS))
    out.push({
      rule: 'no_generic_exec',
      path: `overlay.config.${path}`,
      message:
        'An overlay cannot add a program, its arguments, environment or working directory, or a stdio tool server',
    });
  // The files an agent works by are in its bundle, which a person may have approved: a spawn cannot point it at others.
  for (const block of AGENT_FILE_BLOCKS)
    if (config && typeof config === 'object' && block in config)
      out.push({
        rule: 'overlay_not_allowed',
        path: `overlay.config.${block}`,
        message: "An overlay cannot change an agent's instruction and skill files",
      });
  if (allow.includes('*')) return out;
  const visit = (v: unknown, path: string): void => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    for (const [k, child] of Object.entries(v)) {
      const here = path ? `${path}.${k}` : k;
      if (overlayKeyAllowed(here, allow)) continue;
      // An ancestor of an allowed key is a container: look inside it.
      if (allow.some((e) => e.startsWith(`${here}.`))) visit(child, here);
      else
        out.push({
          rule: 'overlay_not_allowed',
          path: `overlay.config.${here}`,
          message: `The overlay may not set "${here}" (allowed: ${allow.join(', ') || 'nothing'})`,
        });
    }
  };
  visit(config, '');
  return out;
}

/**
 * The allow-list that results from several policies: a key is allowed only when every list allows it. `undefined`
 * stands for a policy that says nothing (the same as `*`). The result is `['*']` only when every list is.
 */
export function narrowOverlayAllow(...lists: (readonly string[] | undefined)[]): string[] {
  let acc: string[] = ['*'];
  for (const list of lists) {
    if (!list || list.includes('*')) continue;
    if (acc.includes('*')) {
      acc = [...new Set(list)];
      continue;
    }
    const next = new Set<string>();
    for (const a of acc) for (const b of list) if (covers(a, b)) next.add(b);
    for (const b of list) for (const a of acc) if (covers(b, a)) next.add(a);
    acc = [...next];
  }
  return acc.sort();
}
