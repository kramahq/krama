import type { Run } from '@kramahq/contract';

/**
 * What a run says while its sandbox is released (ADR-0035). A run that waits a long time for a person gives its sandbox
 * back; the person only needs to know that nothing was lost and that it carries on by itself. Everything an
 * administrator may want (how large the snapshot is, where it is kept, when it was taken, which agents continue their
 * conversation and which start afresh) is in `hibernationDetails`, shown only under the run's details.
 */

export interface HibernationNotice {
  title: string;
  detail: string;
  /** The run is on its way back: something is happening now. */
  busy: boolean;
}

/** What the run waits for, in the words of the person who can end the wait. */
function waitsFor(run: Run): { paused: string; resumes: string } {
  switch (run.status) {
    case 'awaiting_decision':
      return {
        paused: 'while it waits for you',
        resumes: 'it resumes automatically when you answer',
      };
    case 'waiting':
      return {
        paused: 'while it sleeps',
        resumes: 'it resumes automatically when it wakes',
      };
    default:
      return {
        paused: 'while it is paused',
        resumes: 'it carries on where it stopped when you resume it',
      };
  }
}

/** The calm sentence for a hibernated run. `undefined` when the run has its sandbox. */
export function hibernationNotice(run: Run): HibernationNotice | undefined {
  const h = run.hibernation;
  if (!h) return undefined;
  if (h.state === 'restoring')
    return {
      busy: true,
      title: 'Getting ready to continue',
      detail: h.error
        ? 'Bringing this run back is taking longer than usual. Nothing was lost; it is being tried again.'
        : 'This run was paused to save resources while it waited. It is being brought back now and carries on in a moment.',
    };
  const w = waitsFor(run);
  return {
    busy: false,
    title: `Paused to save resources ${w.paused}`,
    detail: `Nothing was lost: ${w.resumes}.`,
  };
}

/** "1.4 MB", "312 KB", "2.1 GB". */
export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${v} bytes` : `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

const at = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

const STATE: Record<NonNullable<Run['hibernation']>['state'], string> = {
  hibernating: 'Saving the workspace and sessions (the sandbox is still held)',
  hibernated: 'Hibernated (the sandbox is released)',
  restoring: 'Restoring into a new sandbox',
};

const SESSION = {
  resume: 'continues its session',
  restart: 'starts afresh and is told so (its backend cannot resume in a new process)',
} as const;

/** Every field an administrator may want, as label and value. Empty when the run is not hibernated. */
export function hibernationDetails(run: Run): [label: string, value: string][] {
  const h = run.hibernation;
  if (!h) return [];
  const s = h.snapshot;
  return [
    ['State', `${STATE[h.state]} since ${at(h.since)}`],
    ['Waiting since', at(h.waitingSince)],
    [
      'After restore',
      h.mode === 'resume'
        ? 'Every agent continues its own session'
        : 'At least one agent starts afresh (organisation policy: restart)',
    ],
    ...h.agents.map(
      (a) =>
        [`Agent ${a.role}`, `${a.backend}: ${SESSION[a.session]} (${a.id})`] as [string, string],
    ),
    ...(s
      ? ([
          ['Snapshot', `${s.id}, taken ${at(s.takenAt)}`],
          [
            'Snapshot size',
            `${sizeText(s.bytes)} compressed, ${s.files.toLocaleString('en-US')} files`,
          ],
          ['Stored at', s.location],
          ['Encrypted at rest', s.encrypted ? 'Yes' : 'No (the storage does not encrypt)'],
          ...s.parts.map(
            (p) =>
              [
                `Part ${p.id}`,
                `${sizeText(p.bytes)}, ${p.files.toLocaleString('en-US')} files, sha256 ${p.sha256.slice(0, 12)}…`,
              ] as [string, string],
          ),
        ] as [string, string][])
      : []),
    ...(h.sandbox
      ? ([['Released sandbox', `${h.sandbox.runnerId} (${h.sandbox.provisioner})`]] as [
          string,
          string,
        ][])
      : []),
    ...(h.attempts ? ([['Restore attempts', String(h.attempts)]] as [string, string][]) : []),
    ...(h.error ? ([['Last restore error', h.error]] as [string, string][]) : []),
  ];
}
