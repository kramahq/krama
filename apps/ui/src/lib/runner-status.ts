import type { Run, RunRunner } from '@kramahq/contract';
import type { Tone } from './status';

/**
 * What a run says about the machine its agents run on (ADR-0035). A laptop that sleeps is normal, so the run page says so
 * calmly, in plain words, and says what happens next. Everything an administrator might need (ids, session and lease
 * state, the grace period) is in `runnerDetails`, shown only under the run's details.
 */

/** How a runner is called to the person who owns it: their own machine is "your machine", as it may be a server. */
export function runnerName(kind: RunRunner['kind']): { Subject: string; subject: string } {
  switch (kind) {
    case 'client':
      return { Subject: 'Your machine', subject: 'your machine' };
    case 'hosted':
      return { Subject: 'The cloud sandbox', subject: 'the cloud sandbox' };
    case 'inprocess':
      return { Subject: 'The runner on this server', subject: 'the runner on this server' };
    default:
      return { Subject: 'The runner', subject: 'the runner' };
  }
}

/** "15 minutes", "2 hours", "1 hour 30 minutes". */
export function graceText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hours = h === 1 ? '1 hour' : `${h} hours`;
  return m === 0 ? hours : `${hours} ${m} minutes`;
}

export interface RunnerNotice {
  tone: Extract<Tone, 'info' | 'warn'>;
  title: string;
  detail: string;
  /** The run is paused because its runner stayed away. */
  paused: boolean;
  /** The runner is away right now. */
  away: boolean;
}

/** The calm sentence for a run whose runner is away, or whose run was paused because of it. `undefined` when all is well. */
export function runnerNotice(run: Run): RunnerNotice | undefined {
  const c = run.consent;
  if (c)
    return {
      tone: 'info',
      paused: false,
      away: false,
      title: `Waiting for your approval on ${c.machine ?? 'your machine'}`,
      detail: `Run \`krama runner approve ${c.code}\` there to let ${c.name} start. Nothing runs until you do.`,
    };
  const r = run.runner;
  if (!r) return undefined;
  const { Subject, subject } = runnerName(r.kind);
  const away = r.state === 'disconnected';
  const grace = graceText(r.graceMs);
  if (r.pause) {
    return {
      tone: 'warn',
      paused: true,
      away,
      title: `Paused: ${subject} was away for more than ${grace}`,
      detail: away
        ? `Nothing was lost and nothing will be sent twice. You can resume the run once ${subject} is back online.`
        : `${Subject} is back. Resume the run to carry on; nothing already done is repeated.`,
    };
  }
  if (away) {
    return {
      tone: 'info',
      paused: false,
      away,
      title: `${Subject} is offline`,
      detail: `This run continues when it reconnects. If that takes more than ${grace}, the run pauses and waits for you.`,
    };
  }
  return undefined;
}

/** What the status badge says instead of "Running" while the runner is away. */
export function runnerBadge(run: Run): { label: string; tone: Tone } | undefined {
  if (run.consent && (run.status === 'running' || run.status === 'planning'))
    return { label: 'Waiting for your approval', tone: 'you' };
  if (run.status === 'running' && run.runner?.state === 'disconnected')
    return { label: `Waiting for ${runnerName(run.runner.kind).subject}`, tone: 'neutral' };
  if (run.status === 'paused' && run.runner?.pause)
    return { label: 'Paused: runner away', tone: 'neutral' };
  return undefined;
}

const KIND: Record<NonNullable<RunRunner['kind']>, string> = {
  client: 'A user’s machine',
  hosted: 'Hosted sandbox',
  inprocess: 'In the server process',
};

const STATE: Record<RunRunner['state'], string> = {
  connected: 'Connected',
  disconnected: 'Disconnected',
  reset: 'Back on a new session (what was in flight is read back from the agents)',
};

const SESSION: Record<NonNullable<RunRunner['session']>, string> = {
  active: 'Active',
  resumable: 'Dropped, kept for a resume',
  ended: 'Ended',
};

const LEASE: Record<NonNullable<RunRunner['lease']>, string> = {
  held: 'Held',
  lapsed: 'Lapsed (the runner refuses new calls for this run until it renews)',
  released: 'Released',
};

const at = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/** Every field an administrator may want, as label and value. */
export function runnerDetails(run: Run): [label: string, value: string][] {
  const r = run.runner;
  const placed: [string, string][] = run.target
    ? [
        [
          'Asked to run on',
          run.target.type === 'hosted' ? 'a hosted sandbox' : `runner ${run.target.runnerId}`,
        ],
      ]
    : [];
  const consent = [...placed, ...consentDetails(run)];
  if (!r) return consent;
  const rows: [string, string][] = [
    ...(run.target
      ? ([
          [
            'Asked to run on',
            run.target.type === 'hosted' ? 'a hosted sandbox' : `runner ${run.target.runnerId}`,
          ],
        ] as [string, string][])
      : []),
    ['Runner id', r.id],
    ...(r.kind ? ([['Type', KIND[r.kind]]] as [string, string][]) : []),
    ['State', `${STATE[r.state]} since ${at(r.since)}`],
    ...(r.lastSeen ? ([['Last seen', at(r.lastSeen)]] as [string, string][]) : []),
    ...(r.session ? ([['Session', SESSION[r.session]]] as [string, string][]) : []),
    ...(r.lease ? ([['Lease on this run', LEASE[r.lease]]] as [string, string][]) : []),
    [
      'Grace period',
      `${graceText(r.graceMs)}${r.unattended ? ' (the longer wait for a runner that takes unattended runs)' : ''}`,
    ],
    ...(r.graceEndsAt && r.state === 'disconnected'
      ? ([['Run pauses at', at(r.graceEndsAt)]] as [string, string][])
      : []),
  ];
  if (r.pause) {
    rows.push(['Paused at', at(r.pause.at)]);
    rows.push([
      'Choices',
      r.pause.options
        .map((o) => (o === 'resume' ? 'Resume when the runner is back' : 'Move to another runner'))
        .join(' · '),
    ]);
  }
  return [...rows, ...consent];
}

const sourceText = (s: NonNullable<Run['consent']>['source']): string => {
  if (!s) return 'Not stated by the server';
  if (s.type === 'git') return `git ${s.url ?? ''}${s.ref ? ` at ${s.ref}` : ''}`.trim();
  return `${s.type}${s.name ? ` ${s.name}` : ''}`;
};

/** What an agent waiting for approval asks for, for an administrator. It is the runner's own reading of the bundle. */
function consentDetails(run: Run): [label: string, value: string][] {
  const c = run.consent;
  if (!c) return [];
  const none = (l: string[]) => (l.length ? l.join(', ') : 'none');
  return [
    [
      'Waiting for approval',
      `${c.name} (${c.kind}) on ${c.machine ?? c.runnerId} since ${at(c.since)}`,
    ],
    ['Approve with', `krama runner approve ${c.code}`],
    ['Bundle digest', c.digest],
    ['Source', sourceText(c.source)],
    ['Backend', `${c.asks.backend}${c.asks.model ? ` (model ${c.asks.model})` : ''}`],
    ['MCP servers', none(c.asks.mcpServers)],
    ['Tools', none(c.asks.tools)],
    ['Secrets (names)', none(c.asks.secrets)],
  ];
}

export interface UnattendedNote {
  title: string;
  detail: string;
}

/** What to tell a person about a run nobody started by hand: where it runs and what a sleeping laptop does to it. */
export function unattendedNote(run: Run): UnattendedNote | undefined {
  const t = run.trigger.type;
  if (t !== 'schedule' && t !== 'webhook' && t !== 'event') return undefined;
  if (['completed', 'failed', 'stopped'].includes(run.status)) return undefined;
  if (run.target?.type === 'hosted')
    return {
      title: 'Started in the cloud',
      detail:
        'Your computer was not available, so this scheduled run started in a hosted sandbox instead.',
    };
  const onLaptop = run.target?.type === 'runner' || run.runner?.kind === 'client';
  return {
    title: 'This run started by itself',
    detail: onLaptop
      ? 'It runs on your machine. If the machine sleeps or loses its network, the work pauses and carries on when it is back. Questions and approvals wait for you in the Inbox.'
      : 'Nobody started it by hand. Questions and approvals wait for you in the Inbox.',
  };
}
