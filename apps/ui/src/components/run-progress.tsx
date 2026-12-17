import type { Run } from '@kramahq/contract';
import { useActivity } from '@/api/live';
import { useNow } from '@/components/live/use-now';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { mayHaveProgressNote, progressNote, type ProgressNote } from '@/lib/follow-ups';

/**
 * The lead's newest note, as one calm line: why nothing seems to happen, in its own words. A new note fades in over the
 * old one. `bare` is the Live view's version, which sits under the stage's caption without a box.
 */
export function ProgressLine({
  note,
  bare,
  className,
}: {
  note: ProgressNote;
  bare?: boolean;
  className?: string;
}) {
  const now = useNow(30_000, !bare);
  return (
    <p
      role="status"
      aria-live="polite"
      className={cn(
        'm-0 text-sm',
        bare
          ? 'text-center text-ink2'
          : 'flex items-baseline gap-2 rounded-card border border-line bg-panel px-3 py-2.5 text-ink',
        className,
      )}
    >
      {!bare && (
        <span className="size-2 shrink-0 translate-y-[-1px] rounded-full bg-info" aria-hidden />
      )}
      <span key={note.id} className="min-w-0 animate-fade">
        <span className="font-medium">Lead</span>
        <span className="sr-only"> says</span>
        {bare ? ': ' : ' '}
        <span className={cn(!bare && 'text-ink2')}>{note.text}</span>
        {!bare && (
          <time className="ml-2 text-[13px] whitespace-nowrap text-ink3" dateTime={note.at}>
            {relativeTime(note.at, now)}
          </time>
        )}
      </span>
    </p>
  );
}

/** The note under a run's header in Details. It loads the run's activity only while the run is in a state to have one. */
export function RunProgress({ run, className }: { run: Run; className?: string }) {
  if (!mayHaveProgressNote(run)) return null;
  return <RunProgressLoaded run={run} className={className} />;
}

function RunProgressLoaded({ run, className }: { run: Run; className?: string | undefined }) {
  const feed = useActivity(run.id);
  const note = progressNote(feed.items, run);
  if (!note) return null;
  return <ProgressLine note={note} className={className} />;
}
