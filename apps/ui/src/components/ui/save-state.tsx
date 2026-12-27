import { Check, CircleAlert, CloudOff, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { Dialog } from './overlay';
import { Button } from './primitives';

export type SaveStateKind = 'saved' | 'saving' | 'offline' | 'refused';

/**
 * One quiet line that says where a person's changes are: saved, on their way, waiting for the network, or refused.
 * Driven by the change queue (`useStudioChanges`); it is a live region, so a screen reader hears it change.
 */
export function SaveState({
  state,
  pending = 0,
  lastSavedAt,
  error,
  className,
}: {
  state: SaveStateKind;
  /** Changes not sent yet. */
  pending?: number;
  /** When the last change was saved (ms since the epoch). */
  lastSavedAt?: number | undefined;
  /** Why the last refused change was refused. */
  error?: string | undefined;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // "Saved just now" grows old while the page is open.
  const [, tick] = useState(0);
  useEffect(() => {
    if (state !== 'saved' || lastSavedAt === undefined) return;
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [state, lastSavedAt]);
  return (
    <div
      aria-live="polite"
      className={cn('flex min-h-6 items-center gap-1.5 text-[13px]', className)}
    >
      {state === 'saving' ? (
        <span className="inline-flex items-center gap-1.5 text-info">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          {pending > 1 ? `Saving ${pending} changes` : 'Saving'}
        </span>
      ) : state === 'offline' ? (
        <span className="inline-flex items-start gap-1.5 text-warn">
          <CloudOff className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          Not sent yet. You are offline; it will be sent when you are back.
        </span>
      ) : state === 'refused' ? (
        <>
          <span className="inline-flex items-center gap-1.5 text-bad">
            <CircleAlert className="size-3.5 shrink-0" aria-hidden />A change was refused
          </span>
          {error && (
            <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
              Show
            </Button>
          )}
          <Dialog
            open={open}
            onClose={() => setOpen(false)}
            title="A change was refused"
            width="sm"
            footer={<Button onClick={() => setOpen(false)}>Close</Button>}
          >
            <p className="m-0 break-words">{error}</p>
            <p className="m-0 mt-2 text-[13px] text-ink3">
              The change was not saved. A text you wrote is still in its field.
            </p>
          </Dialog>
        </>
      ) : (
        <span className="inline-flex items-center gap-1.5 text-ink3">
          <Check className="size-3.5" aria-hidden />
          {lastSavedAt === undefined
            ? 'Saved'
            : `Saved ${relativeTime(new Date(lastSavedAt).toISOString())}`}
        </span>
      )}
    </div>
  );
}
