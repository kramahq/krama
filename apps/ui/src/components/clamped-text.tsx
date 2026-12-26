import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

const LINES = { 1: 'line-clamp-1', 2: 'line-clamp-2', 3: 'line-clamp-3' } as const;

/** Long text cut after a few lines, with "Show more" only when something is cut. */
export function ClampedText({
  lines = 2,
  children,
  className,
}: {
  lines?: keyof typeof LINES;
  children: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, children]);
  return (
    <div className={cn('min-w-0', className)}>
      <div ref={box} className={cn('[overflow-wrap:anywhere]', !open && LINES[lines])}>
        {children}
      </div>
      {(cut || open) && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-mx-1 rounded-md border-0 bg-transparent px-1 text-[13px] font-medium text-ink underline decoration-line2 underline-offset-2 transition-colors duration-150 hover:decoration-ink pointer-coarse:min-h-10"
        >
          {open ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}
