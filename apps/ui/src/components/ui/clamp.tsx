import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { Button } from './primitives';

/**
 * Text cut to a few lines, with a button that shows the rest. The button is only there when something is really cut, and
 * a screen reader always gets the whole text. Opening it is instant: its height never moves (DESIGN.md, Motion).
 */
export function Clamp({
  lines = 2,
  fade = false,
  more = 'Show more',
  less = 'Show less',
  of,
  children,
  className,
}: {
  /** How many lines are shown while it is closed. */
  lines?: number;
  /** For a long document: the last lines fade out, in place of an ellipsis. */
  fade?: boolean;
  more?: string;
  less?: string;
  /** What the text is, for a screen reader: "Show more of step 2". */
  of?: string;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  const [open, setOpen] = useState(false);

  // The text and its width both decide whether it is cut. It can only be measured while it is closed.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, lines, children]);

  return (
    <div
      className={cn(
        'flex min-w-0',
        // One line keeps its button beside it, or cutting it would save nothing.
        lines === 1 && !open ? 'items-baseline gap-2' : 'flex-col items-start',
        className,
      )}
    >
      <div
        id={id}
        ref={box}
        // Something inside that takes the focus (a link) is never left hidden under the cut.
        onFocus={(e) => {
          const b = box.current;
          if (
            cut &&
            b &&
            e.target.getBoundingClientRect().bottom > b.getBoundingClientRect().bottom
          )
            setOpen(true);
        }}
        className={cn(
          'w-full min-w-0 flex-1 break-words',
          !open && 'overflow-hidden',
          !open && fade && cut && 'mask-b-from-60%',
        )}
        style={
          open
            ? undefined
            : fade
              ? { maxHeight: `${lines}lh` }
              : { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines }
        }
      >
        {children}
      </div>
      {(cut || open) && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={of ? `${open ? less : more} of ${of}` : undefined}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className={cn(
            'hit h-6 px-2 text-xs font-medium text-ink3 hover:text-ink pointer-coarse:h-9',
            lines === 1 && !open ? '-my-1 -mr-2' : '-ml-2',
          )}
        >
          {open ? less : more}
        </Button>
      )}
    </div>
  );
}
