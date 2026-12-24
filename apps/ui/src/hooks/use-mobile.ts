import { useSyncExternalStore } from 'react';

function media(query: string) {
  const subscribe = (changed: () => void) => {
    const list = window.matchMedia(query);
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  };
  const now = () => window.matchMedia(query).matches;
  return () => useSyncExternalStore(subscribe, now);
}

/** Whether the window is as narrow as a phone. Right from the first render, so a sheet opens from the correct edge. */
export const useIsMobile = media('(max-width: 767px)');
