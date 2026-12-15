import { useCallback, useEffect, useRef, useState } from 'react';

/** How long a beat stays on screen. Exported so a test can make it short. */
export const pace = {
  /** The least time a beat is shown while following a run that is moving. */
  dwellMs: 1200,
  /** Behind by more than this and the view skips to the newest beat. */
  maxBehindMs: 8000,
  /** One beat of a replay at 1x. */
  replayMs: 1800,
};

export type Speed = 1 | 2 | 4;
type Mode = 'follow' | 'pinned' | 'replay';

/**
 * Which beat the stage shows. Following a run that is moving shows each new beat for at least a moment, in order, and
 * jumps to the newest when it has fallen too far behind. Choosing a moment pins the view there until you go back.
 * A replay walks the beats from the start.
 */
export function usePlayback(count: number, active: boolean) {
  const last = count - 1;
  const [mode, setMode] = useState<Mode>('follow');
  const [shown, setShown] = useState(last);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(1);
  const changedAt = useRef(0);

  const show = useCallback((i: number) => {
    changedAt.current = Date.now();
    setShown(i);
  }, []);

  // Following: catch up to the newest, one beat at a time, each shown for its moment. Every change is made from a timer.
  useEffect(() => {
    if (mode !== 'follow' || shown === last) return;
    const skip = shown > last || shown < -1 || (last - shown) * pace.dwellMs > pace.maxBehindMs;
    const wait = skip ? 0 : Math.max(0, pace.dwellMs - (Date.now() - changedAt.current));
    const t = setTimeout(() => show(skip ? last : shown + 1), wait);
    return () => clearTimeout(t);
  }, [mode, shown, last, show]);

  // Replaying: walk forward; at the end, rest on the newest.
  useEffect(() => {
    if (mode !== 'replay' || !playing) return;
    const end = shown >= last;
    const t = setTimeout(
      () => {
        if (end) {
          setPlaying(false);
          setMode('follow');
        } else show(shown + 1);
      },
      end ? 0 : pace.replayMs / speed,
    );
    return () => clearTimeout(t);
  }, [mode, playing, shown, last, speed, show]);

  const goTo = useCallback(
    (i: number) => {
      const at = Math.max(0, Math.min(i, last));
      setPlaying(false);
      if (active && at === last) setMode('follow');
      else setMode('pinned');
      show(at);
    },
    [active, last, show],
  );
  const step = (d: number) => goTo((shown < 0 ? last : shown) + d);
  const live = () => {
    setPlaying(false);
    setMode('follow');
    show(last);
  };
  const replay = () => {
    if (count === 0) return;
    setMode('replay');
    setPlaying(true);
    show(0);
  };
  /** Space: pause what is moving, or start it again. */
  const toggle = () => {
    if (mode === 'replay') {
      if (!playing && shown >= last) show(0);
      setPlaying(!playing);
    } else if (mode === 'follow') {
      if (active) goTo(shown);
      else replay();
    } else if (active) live();
    else {
      setMode('replay');
      setPlaying(true);
      if (shown >= last) show(0);
    }
  };

  return {
    shown: Math.min(shown, last),
    following: mode === 'follow',
    replaying: mode === 'replay',
    playing,
    speed,
    setSpeed,
    goTo,
    step,
    live,
    replay,
    toggle,
  };
}
