import type { Decision, Phase, Run } from '@kramahq/contract';

/**
 * How long things took, said the way a person says it: "10 min 44 s", "2 hr 5 min". Seconds are kept under an hour,
 * minutes under a day; past that the smaller unit is dropped once it adds nothing.
 */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} hr ${m % 60} min` : `${h} hr`;
  const d = Math.floor(h / 24);
  return h % 24
    ? `${d} ${d === 1 ? 'day' : 'days'} ${h % 24} hr`
    : `${d} ${d === 1 ? 'day' : 'days'}`;
}

const t = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const n = Date.parse(iso);
  return Number.isNaN(n) ? undefined : n;
};

/** How long the run took (ended) or has been going (still active), or nothing when it has not started. */
export function runSpan(
  run: Pick<Run, 'startedAt' | 'endedAt' | 'createdAt'>,
  now: number = Date.now(),
): { ms: number; ended: boolean } | undefined {
  const start = t(run.startedAt);
  if (start === undefined) return undefined;
  const end = t(run.endedAt);
  return end !== undefined ? { ms: end - start, ended: true } : { ms: now - start, ended: false };
}

/** When a decision was open: from when it was asked until it was answered, expired or withdrawn (or now). */
function openSpan(d: Decision, now: number): [number, number] | undefined {
  const from = t(d.createdAt);
  if (from === undefined) return undefined;
  const to = t(d.resolution?.at) ?? t(d.resolvedAt) ?? (d.status === 'pending' ? now : undefined);
  return to === undefined ? undefined : [from, to];
}

export interface PhaseTiming {
  /** From the phase's start to its end, or to now while it is going. */
  ms: number;
  /** The part of that a question to a person was open. */
  waitingMs: number;
  ongoing: boolean;
}

/**
 * How long a phase took, and how much of it went on waiting for a person: the time any question was open inside the
 * phase's own window (a question with a different phase is not counted; overlapping questions count once).
 */
export function phaseTiming(
  phase: Pick<Phase, 'id' | 'startedAt' | 'endedAt'>,
  decisions: readonly Decision[],
  now: number = Date.now(),
): PhaseTiming | undefined {
  const start = t(phase.startedAt);
  if (start === undefined) return undefined;
  const ended = t(phase.endedAt);
  const end = ended ?? now;
  const spans = decisions
    .filter((d) => !d.phaseId || d.phaseId === phase.id)
    .map((d) => openSpan(d, now))
    .filter((s): s is [number, number] => !!s)
    .map(([a, b]) => [Math.max(a, start), Math.min(b, end)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let waiting = 0;
  let reach = -Infinity;
  for (const [a, b] of spans) {
    const from = Math.max(a, reach);
    if (b > from) waiting += b - from;
    reach = Math.max(reach, b);
  }
  return { ms: Math.max(0, end - start), waitingMs: waiting, ongoing: ended === undefined };
}

/** Whether the waiting is worth saying: at least half a minute, and at least a fifth of the phase. */
export const waitingWorthSaying = (p: PhaseTiming): boolean =>
  p.waitingMs >= 30_000 && p.waitingMs >= p.ms * 0.2;
