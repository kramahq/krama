import { useMemo } from 'react';
import { cn } from '@/lib/cn';
import { foldSame, lineDiff } from '@/lib/line-diff';

/**
 * Two texts compared line by line: what was taken out with a minus on the bad tone, what was put in with a plus on the
 * ok tone, unchanged lines quiet, and long runs of unchanged lines folded to "N lines the same". Long lines wrap; the
 * block never scrolls the page sideways.
 */
export function TextDiff({
  before = '',
  after = '',
  className,
}: {
  before?: string | undefined;
  after?: string | undefined;
  className?: string;
}) {
  const rows = useMemo(() => foldSame(lineDiff(before, after)), [before, after]);
  return (
    <div
      className={cn(
        'measured flex min-w-0 flex-col overflow-hidden rounded-control border border-line bg-panel py-1 text-xs leading-5',
        className,
      )}
    >
      {rows.length === 0 && <div className="px-3 text-ink3">Both are empty</div>}
      {rows.map((r, i) =>
        r.kind === 'fold' ? (
          <div key={i} className="px-3 py-0.5 text-ink3">
            {r.count} lines the same
          </div>
        ) : (
          <div
            key={i}
            className={cn(
              'grid grid-cols-[1.25rem_minmax(0,1fr)] pr-3 whitespace-pre-wrap break-words',
              r.kind === 'removed' && 'bg-bad/10 text-ink',
              r.kind === 'added' && 'bg-ok/10 text-ink',
              r.kind === 'same' && 'text-ink3',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'text-center select-none',
                r.kind === 'removed' && 'text-bad',
                r.kind === 'added' && 'text-ok',
              )}
            >
              {r.kind === 'removed' ? '-' : r.kind === 'added' ? '+' : ''}
            </span>
            <span>
              <span className="sr-only">
                {r.kind === 'removed' ? 'Removed: ' : r.kind === 'added' ? 'Added: ' : ''}
              </span>
              {r.text || ' '}
            </span>
          </div>
        ),
      )}
    </div>
  );
}
