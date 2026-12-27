import type { StudioOutline } from '@kramahq/contract';
import { pluralise } from '@/lib/format';

/** What the picture of the team does not say, in one line under it: its size, and when a person is asked. */
export function TeamFacts({
  outline,
  onShowWork,
}: {
  outline: StudioOutline;
  /** Switches to the place these are listed (the "How it works" tab). */
  onShowWork: () => void;
}) {
  const { agents, stops, inputs } = outline;
  const link =
    'rounded border-0 bg-transparent p-0 text-ink underline decoration-line2 underline-offset-2 transition-colors duration-150 hover:decoration-ink pointer-coarse:min-h-11';
  return (
    <p className="m-0 flex flex-wrap items-baseline justify-center gap-x-6 gap-y-1 border-t border-line pt-3 text-[13px] text-ink2">
      <span>{pluralise(agents.length, 'agent')}</span>
      {stops.length > 0 ? (
        <button type="button" onClick={onShowWork} className={link}>
          Asks a person at {pluralise(stops.length, 'point')}
        </button>
      ) : (
        <span>Asks a person only to approve the result, in review mode</span>
      )}
      {inputs.length > 0 && (
        <button type="button" onClick={onShowWork} className={link}>
          {pluralise(inputs.length, 'question')} at the start
        </button>
      )}
    </p>
  );
}
