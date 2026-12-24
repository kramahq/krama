import type { Me } from '@kramahq/contract';
import type { OperationTypes } from '@kramahq/sdk';
import { API_BASE } from '@/api/client';
import { isAdmin as hasAdmin } from '@/lib/roles';

/**
 * How the web app talks about a machine (ADR-0035, ADR-0038). End users see a name, whose it is and whether it is
 * online. Everything an administrator may need (ids, key thumbprint, versions) is in `runnerDetailRows`, shown only
 * under "Details".
 */

/** A machine as the API lists it. */
export type RunnerView = OperationTypes['listRunners']['response']['items'][number];

export type RunnerOs = 'unix' | 'windows';

/** The operating system the browser is on: Windows gets the PowerShell command, everything else the shell one. */
export function detectOs(userAgent: string = globalThis.navigator?.userAgent ?? ''): RunnerOs {
  return /windows/i.test(userAgent) ? 'windows' : 'unix';
}

/**
 * The address the install scripts are served from: the server the web app talks to. The web app and the server are
 * normally one origin; when the API is on an absolute address, that address wins.
 */
export function serverOrigin(
  apiBase: string = API_BASE,
  here: string = globalThis.location?.origin ?? '',
): string {
  try {
    if (/^https?:\/\//i.test(apiBase)) return new URL(apiBase).origin;
  } catch {
    /* fall through to the page's own origin */
  }
  return here;
}

/** The one-line install and attach command for an OS; with an enrolment token it attaches without a browser. */
export function installCommand(os: RunnerOs, origin: string, enrolToken?: string): string {
  if (os === 'windows') {
    const set = enrolToken ? `$env:KRAMA_ENROLL='${enrolToken}'; ` : '';
    return `${set}irm ${origin}/install.ps1 | iex`;
  }
  const set = enrolToken ? `KRAMA_ENROLL=${enrolToken} ` : '';
  return `curl -fsSL ${origin}/install.sh | ${set}sh`;
}

/** Where a person with no browser on the machine types the code its installer shows (RFC 8628). */
export const deviceCodeUrl = (origin: string): string => `${origin}/oauth/device`;

/** Kept for the screens that pass the whole `Me`; the rule itself lives in roles.ts. */
export const isAdmin = (me: Pick<Me, 'roles'> | undefined): boolean => hasAdmin(me?.roles);

export type RunnerState = 'online' | 'fallback' | 'offline' | 'revoked' | 'pending';

/**
 * `fallback`: alive, but its WebSocket is blocked, so it reaches Krama only through the fallback (an HTTPS long poll).
 * It is not given work until its WebSocket is back, so pickers treat it as offline.
 */
export function runnerState(
  r: Pick<RunnerView, 'status' | 'connected'> & Partial<Pick<RunnerView, 'fallback'>>,
): RunnerState {
  if (r.status === 'revoked') return 'revoked';
  if (r.status === 'pending') return 'pending';
  if (r.connected) return 'online';
  return r.fallback ? 'fallback' : 'offline';
}

/** "Online", "Offline since 3 hours ago", "Revoked 2 days ago", "Waiting for approval". */
export function runnerStatusText(r: RunnerView, ago: (iso: string | undefined) => string): string {
  switch (runnerState(r)) {
    case 'online':
      return 'Online';
    case 'revoked':
      return r.revokedAt ? `Revoked ${ago(r.revokedAt)}` : 'Revoked';
    case 'pending':
      return 'Waiting for approval';
    case 'fallback':
      return 'Reaching Krama through the fallback';
    case 'offline': {
      // The server's own "last seen"; an older server only gives the last time it signed in.
      const since = r.lastSeenAt ?? r.lastTokenAt ?? r.attachedAt;
      return since ? `Offline since ${ago(since)}` : 'Offline';
    }
  }
}

export const STATE_TONE: Record<RunnerState, 'ok' | 'neutral' | 'bad' | 'warn' | 'you'> = {
  online: 'ok',
  fallback: 'warn',
  offline: 'neutral',
  revoked: 'bad',
  pending: 'you',
};

/** What kind of machine it is, from the point of view of the person looking: "Your machine", "Sam's machine". */
export function runnerKindText(r: RunnerView, meId: string | undefined): string {
  if (r.kind === 'hosted') return 'Cloud sandbox';
  if (r.ownerId === meId) return 'Your machine';
  return r.ownerName ? `${r.ownerName}'s machine` : 'A colleague’s machine';
}

const HOW: Record<RunnerView['attachedVia'], string> = {
  browser: 'Approved in the browser',
  device: 'Approved with a device code',
  enrolment: 'Enrolment token',
};

const at = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/** Every field an administrator may want, as label and value. Fields the server does not send are left out. */
export function runnerDetailRows(r: RunnerView): [label: string, value: string][] {
  const rows: [string, string | undefined][] = [
    ['Runner id', r.id],
    ['Type', r.kind === 'hosted' ? 'Hosted sandbox' : 'A person’s own machine'],
    ['Operating system', r.os],
    ['Runner version', r.version],
    ['Attached by', r.ownerName ? `${r.ownerName} (${r.ownerId})` : r.ownerId],
    [
      'Attached',
      r.attachedAt
        ? `${at(r.attachedAt)}, ${HOW[r.attachedVia].toLowerCase()}`
        : HOW[r.attachedVia],
    ],
    ...runnerAwakeRows(r),
    ['Key', r.keyThumbprint ? `${r.keyAlg ?? ''} ${r.keyThumbprint}`.trim() : undefined],
    ['Key last changed', r.keyRotatedAt ? at(r.keyRotatedAt) : undefined],
    ['Last seen', r.lastSeenAt && !r.connected ? at(r.lastSeenAt) : undefined],
    ['Last signed in', r.lastTokenAt ? at(r.lastTokenAt) : undefined],
    [
      'Revoked',
      r.revokedAt ? `${at(r.revokedAt)}${r.revokedBy ? ` by ${r.revokedBy}` : ''}` : undefined,
    ],
  ];
  return rows.filter((x): x is [string, string] => x[1] !== undefined);
}

/**
 * For anyone: what the fallback means and what usually causes it, in two sentences. Nothing while the machine is not on
 * the fallback.
 */
export function runnerFallbackText(r: RunnerView): string | undefined {
  if (runnerState(r) !== 'fallback' || !r.fallback) return undefined;
  return `It is on, but its connection to Krama is blocked, so it takes no work until that is fixed. ${r.fallback.hint}`;
}

const RESCUE_REASON: Record<NonNullable<RunnerView['fallback']>['reason'], string> = {
  ws_refused: 'WebSocket refused',
  ws_timeout: 'WebSocket timed out',
  ws_closed: 'WebSocket cut soon after opening',
  tls_failed: 'certificate not trusted (TLS interception)',
  proxy_error: 'proxy error',
  unknown: 'unknown',
};

/** For administrators: exactly how it reaches Krama now. */
export function runnerFallbackRows(r: RunnerView): [label: string, value: string][] {
  const f = r.fallback;
  if (!f || runnerState(r) !== 'fallback') return [];
  return [
    ['Fallback since', at(f.since)],
    ['Last fallback poll', at(f.lastPollAt)],
    ['Why the WebSocket fails', `${RESCUE_REASON[f.reason]} (${f.reason})`],
    ['Failed attempts in a row', String(f.attempts)],
  ];
}

/** What a machine says about scheduled runs and sleep, in plain words. Nothing for a machine that is offline or silent. */
export function runnerAwakeText(r: RunnerView): string[] {
  if (r.kind === 'hosted' || !r.connected) return [];
  const out: string[] = [];
  if (r.acceptsUnattended === true) out.push('Takes scheduled runs.');
  else if (r.acceptsUnattended === false)
    out.push(
      'Does not take scheduled runs. Turn this on in the runner’s settings on that machine.',
    );
  const k = r.keepAwake;
  if (k) {
    if (k.state === 'unavailable')
      out.push('Cannot be kept awake, so runs pause while it sleeps and carry on when it wakes.');
    else if (k.state === 'on-battery') out.push('On battery, so it may sleep and pause runs.');
    else if (k.mode === 'never') out.push('May sleep: runs pause while it sleeps.');
    else if (k.state === 'holding') out.push('Kept awake while a run is going.');
    else out.push('Stays awake while a run is going.');
  }
  return out;
}

const AWAKE_MODE = {
  'while-running': 'while a run is active',
  always: 'always',
  never: 'never',
} as const;

/** For administrators: the exact keep-awake and unattended state. */
export function runnerAwakeRows(r: RunnerView): [string, string][] {
  const rows: [string, string][] = [];
  if (r.acceptsUnattended !== undefined)
    rows.push([
      'Scheduled runs',
      r.acceptsUnattended ? 'accepted (pre-approved agents only)' : 'refused',
    ]);
  const k = r.keepAwake;
  if (k)
    rows.push([
      'Keep awake',
      `${AWAKE_MODE[k.mode]}${k.onlyOnMains ? ', only on mains power' : ''}: ${k.state}${k.method ? ` via ${k.method}` : ''}${k.reason ? ` (${k.reason})` : ''}`,
    ]);
  return rows;
}

const LINK_STATE = {
  connected: 'connected',
  disconnected: 'away',
  reset: 'back on a new session',
} as const;

const LEASE = { held: 'held', lapsed: 'lapsed', released: 'released' } as const;

/** For administrators: the link and session as the server sees them, and the runs the machine holds. */
export function runnerLinkRows(r: RunnerView): [label: string, value: string][] {
  const rows: [string, string][] = [];
  const l = r.link;
  if (l) {
    rows.push([
      'Link',
      `${LINK_STATE[l.state]} since ${at(l.since)}${l.session ? `, session ${l.session}` : ''}`,
    ]);
    if (l.graceEndsAt) rows.push(['Runs wait for it until', at(l.graceEndsAt)]);
  }
  if (r.runs?.length)
    rows.push([
      r.runs.length === 1 ? 'Run it holds' : 'Runs it holds',
      r.runs.map((x) => `${x.runId} (lease ${LEASE[x.lease]})`).join(', '),
    ]);
  return rows;
}

/** A name a person may give a machine: what the server accepts. */
export function machineNameError(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'Give the machine a name.';
  if (n.length > 64) return 'Keep the name to 64 characters.';
  return undefined;
}

// ---- Updates (M13.3i) --------------------------------------------------------------

type UpdateInfo = NonNullable<RunnerView['update']>;
type BackendInfo = NonNullable<RunnerView['backends']>[number];

/** One plain sentence about a machine's version. End users get this and nothing more. */
export function updateLine(r: Pick<RunnerView, 'update' | 'status'>): string | undefined {
  const u = r.update;
  if (!u || r.status !== 'active') return undefined;
  const to = u.target ? ` ${u.target}` : '';
  switch (u.state) {
    case 'current':
    case 'unknown':
      return 'Up to date';
    case 'updating':
      return 'Updating…';
    case 'available':
      return 'Update available: it will update by itself';
    case 'awaiting_approval':
      return `Waiting for an administrator to approve${to}`;
    case 'held':
      return 'An update is coming to this machine soon';
    case 'stopped':
      return 'Updates are paused for now';
    case 'pinned':
      return 'Kept on this version by your administrator';
    case 'below_minimum':
      return 'Too old to run work: it is updating';
  }
}

/** A tone for the update line: only things that need attention are not neutral. */
export const updateTone = (u: UpdateInfo | undefined): 'neutral' | 'warn' =>
  u?.state === 'below_minimum' || u?.state === 'awaiting_approval' ? 'warn' : 'neutral';

/** One warning per provider tool that is older than the backend or a pack needs. The tool stays the user's. */
export function cliWarnings(r: Pick<RunnerView, 'backends'>): string[] {
  return (r.backends ?? [])
    .filter((b) => b.cli?.tooOld)
    .map((b) => {
      const c = b.cli!;
      return `${c.name} ${c.version ?? ''} is older than ${c.minimum ?? 'the version'} that this pack needs; update it on that machine.`.replace(
        / {2,}/g,
        ' ',
      );
    });
}

/** Extra rows for administrators: where the machine stands, its last update event, and each backend's versions. */
export function updateDetailRows(r: RunnerView): [label: string, value: string][] {
  const u = r.update;
  const rows: [string, string | undefined][] = [];
  if (u) {
    rows.push(['Update state', u.state.replace(/_/g, ' ')]);
    rows.push(['Channel', u.channel]);
    if (u.target) rows.push(['Moving to', u.target]);
    if (u.last)
      rows.push([
        'Last update event',
        [
          u.last.state.replace(/_/g, ' '),
          u.last.version ? `version ${u.last.version}` : undefined,
          u.last.other
            ? u.last.state === 'rolled_back'
              ? `(${u.last.other} failed)`
              : `(from ${u.last.other})`
            : undefined,
          u.last.detail,
        ]
          .filter(Boolean)
          .join(' · '),
      ]);
  }
  for (const b of r.backends ?? []) rows.push([`Backend ${b.id}`, backendText(b)]);
  return rows.filter((x): x is [string, string] => x[1] !== undefined);
}

function backendText(b: BackendInfo): string {
  const parts = [
    b.installed
      ? `wrapper ${b.version ?? 'installed'}`
      : b.onDemand
        ? 'installs when needed'
        : 'not installed',
    b.cli
      ? `${b.cli.name} ${b.cli.version ?? 'version unknown'}${b.cli.tooOld ? ` (needs ${b.cli.minimum})` : ''}`
      : undefined,
    b.signedIn === true ? 'signed in' : b.signedIn === false ? 'signed out' : undefined,
    b.detail,
  ];
  return parts.filter(Boolean).join(' · ');
}
