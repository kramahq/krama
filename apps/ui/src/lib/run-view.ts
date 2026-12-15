import { useCallback, useState } from 'react';

export type RunView = 'live' | 'details';
export const RUN_VIEW_KEY = 'krama.runView';

/** The view of a run you chose last. Live until you choose otherwise. */
export function readRunView(): RunView {
  try {
    return localStorage.getItem(RUN_VIEW_KEY) === 'details' ? 'details' : 'live';
  } catch {
    return 'live';
  }
}

export function useRunView(): [RunView, (v: RunView) => void] {
  const [view, setView] = useState<RunView>(readRunView);
  const choose = useCallback((v: RunView) => {
    setView(v);
    try {
      localStorage.setItem(RUN_VIEW_KEY, v);
    } catch {
      // A browser that will not store it still shows the view you chose, for this visit.
    }
  }, []);
  return [view, choose];
}
