import { useSyncExternalStore } from 'react';

/**
 * Things a person has deleted that are held for a few seconds so the deletion can be undone (see `Undoable` in the
 * toast). A list leaves them out at once; "Undo" lets them back in; the deletion itself is sent when the time is up.
 * Kept outside React so a screen that is closed meanwhile does not lose the wait.
 */
let held: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

const key = (kind: string, id: string) => `${kind}:${id}`;
const change = (fn: (s: Set<string>) => void) => {
  const next = new Set(held);
  fn(next);
  held = next;
  for (const l of listeners) l();
};

/** Leaves a thing out of the lists. */
export const hideForUndo = (kind: string, id: string) => change((s) => s.add(key(kind, id)));
/** Lets it back in: it was undone, or it is gone for good (or could not be removed). */
export const releaseHidden = (kind: string, id: string) => change((s) => s.delete(key(kind, id)));

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Whether things of `kind` are being held, as a function of the id. Changes when anything is hidden or released. */
export function useHidden(kind: string): (id: string) => boolean {
  const all = useSyncExternalStore(subscribe, () => held);
  return (id) => all.has(key(kind, id));
}
