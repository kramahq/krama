export interface SnoozePreset {
  id: 'hour' | 'tomorrow' | 'week';
  label: string;
  until: Date;
}

const at9 = (d: Date): Date => {
  const x = new Date(d);
  x.setHours(9, 0, 0, 0);
  return x;
};

/**
 * The times a decision can be snoozed to: in an hour, tomorrow at 09:00, next Monday at 09:00 (all local). One that
 * would land at or after the decision's deadline is left out, since the server refuses it.
 */
export function snoozePresets(now: Date, deadline?: string): SnoozePreset[] {
  const hour = new Date(now.getTime() + 3_600_000);
  const tomorrow = at9(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const toMonday = (8 - now.getDay()) % 7 || 7;
  const week = at9(new Date(now.getFullYear(), now.getMonth(), now.getDate() + toMonday));
  const all: SnoozePreset[] = [
    { id: 'hour', label: 'For 1 hour', until: hour },
    { id: 'tomorrow', label: 'Until tomorrow morning', until: tomorrow },
    { id: 'week', label: 'Until next week', until: week },
  ];
  const limit = deadline ? Date.parse(deadline) : Infinity;
  return all.filter((p) => p.until.getTime() < limit);
}

/** "Mon 09:00", or "09:00" when it is today: short enough for a toast and a quiet line. */
export function shortLocal(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day}, ${time}`;
}

/** The decision is snoozed right now. */
export const isSnoozed = (d: { deferredUntil?: string | undefined }, now = Date.now()): boolean =>
  !!d.deferredUntil && Date.parse(d.deferredUntil) > now;
