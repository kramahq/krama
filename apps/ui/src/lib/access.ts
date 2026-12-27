import type { PermissionRequest } from '@kramahq/contract';

/*
 * What a pack asks to be allowed, in words, and with the same thing asked by several agents said once. The words never
 * replace what is consented to: every request keeps its id, and its raw setting is one step away in the same row.
 */

/**
 * Backend settings in words, by setting and value. Only values whose meaning is written down by the backend itself (the
 * Claude Agent SDK's `PermissionMode`, the `sandboxMode` and `networkAccessEnabled` of a2a-codex). Any other value is
 * shown with the backend's own description of the setting: never add one here from memory, and never make one sound safer.
 */
const SETTINGS: Record<string, Record<string, string>> = {
  'claude.permissionMode': {
    default: 'Asks before it does something risky',
    acceptEdits: 'Changes files without asking each time',
    plan: 'Only plans, and runs no tools',
    dontAsk: 'Never asks, and may only use what is allowed beforehand',
    bypassPermissions: 'Does anything without asking, with every permission check off',
  },
  'claude.dangerouslyAllowBypassPermissions': {
    true: 'May run with every permission check off',
  },
  'codex.sandboxMode': {
    'read-only': 'Reads files, and cannot change them',
    'workspace-write': 'Changes files in its working folder',
    'danger-full-access': 'Reads and changes any file, with no sandbox',
  },
  'codex.networkAccessEnabled': {
    true: 'Reaches the network from its sandbox',
  },
};

/** A setting that holds a secret. Its value is never written on the screen. */
const isSecret = (subject: string) => /(token|secret|password|apikey)$/i.test(subject);

const MEMORY: Record<string, string> = {
  read: 'Reads',
  propose: 'Proposes changes to',
  write: 'Writes',
};

const lastPart = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** The request the server adds for a source nobody has marked as trusted. */
export const isSourceRequest = (p: Pick<PermissionRequest, 'requestedBy'>) =>
  p.requestedBy === 'source';

/** What is asked, as one plain line. */
export function accessTitle(p: PermissionRequest): string {
  if (isSourceRequest(p)) return 'Uses a source that is not on the trusted list';
  switch (p.kind) {
    case 'mcp_server':
    case 'tool':
      return `Uses the tool ${p.subject}`;
    case 'network':
      return `Connects to ${p.subject}`;
    case 'secret_ref':
      return `Gets the key ${p.subject}`;
    case 'memory_scope':
      return `${MEMORY[p.access ?? ''] ?? 'Uses'} shared memory ${p.subject}`;
    case 'script_execution':
      return `Runs scripts from the skill ${lastPart(p.subject)}`;
    case 'workspace': {
      const known = p.access === undefined ? undefined : SETTINGS[p.subject]?.[p.access];
      if (known) return known;
      const what = p.reason?.trim().replace(/\.$/, '') || p.subject;
      return p.access === undefined || isSecret(p.subject) ? what : `${what}: ${p.access}`;
    }
  }
}

/** The request as it is written in the pack: the setting and its value, or what is run or reached. */
export function accessRaw(p: PermissionRequest): string {
  if (p.access === undefined) return p.subject;
  if (p.kind === 'workspace')
    return `${p.subject} = ${isSecret(p.subject) ? '(hidden)' : p.access}`;
  return `${p.subject}, ${p.access}`;
}

/** The same thing asked by one or more agents. */
export interface AccessGroup {
  key: string;
  title: string;
  raw: string;
  risk: PermissionRequest['risk'];
  kind: PermissionRequest['kind'];
  /** From the source itself and not from an agent: its sentence is always shown. */
  source: boolean;
  requests: PermissionRequest[];
}

const ORDER: Record<PermissionRequest['risk'], number> = { high: 0, medium: 1, low: 2 };

/** Requests for the same thing at the same risk become one row, the riskiest first. No request is ever left out. */
export function groupAccess(permissions: readonly PermissionRequest[]): AccessGroup[] {
  const groups = new Map<string, AccessGroup>();
  for (const p of permissions) {
    const source = isSourceRequest(p);
    const key = JSON.stringify([p.kind, p.subject, p.access ?? null, p.risk, source]);
    const group = groups.get(key);
    if (group) group.requests.push(p);
    else
      groups.set(key, {
        key,
        title: accessTitle(p),
        raw: accessRaw(p),
        risk: p.risk,
        kind: p.kind,
        source,
        requests: [p],
      });
  }
  return [...groups.values()].sort((a, b) => ORDER[a.risk] - ORDER[b.risk]);
}
