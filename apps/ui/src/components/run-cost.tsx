import type { Run, RunCost as Cost } from '@kramahq/contract';
import { LoadError } from '@/pages/errors';
import { formatSpend, formatUsage, percentUsed } from '@/lib/format';
import { cn } from '@/lib/cn';
import { useRunCost } from '@/lib/run-files';
import { Card, Skeleton } from './ui/primitives';

type Row = Cost['byAgent'][number];

function Breakdown({
  title,
  rows,
  usage,
  empty,
}: {
  title: string;
  rows: readonly Row[];
  usage?: boolean;
  empty: string;
}) {
  return (
    <section aria-label={title}>
      <h3 className="m-0 mb-2 text-[11px] font-normal tracking-wide text-ink3 uppercase">
        {title}
      </h3>
      {rows.length === 0 ? (
        <p className="m-0 text-sm text-ink3">{empty}</p>
      ) : (
        <table className="w-full border-collapse text-sm">
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-line first:border-t-0">
                <th scope="row" className="py-2 pr-3 text-left font-medium">
                  {r.label}
                  {usage && r.usage.length > 0 && (
                    <span className="block text-xs font-normal text-ink3">
                      {r.usage.map(formatUsage).join(' · ')}
                    </span>
                  )}
                </th>
                <td
                  className={cn(
                    'py-2 text-right align-top whitespace-nowrap',
                    r.cost === null ? 'text-ink3' : 'font-mono',
                  )}
                >
                  {formatSpend(r.cost)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** What the run cost: the total and who and what it went on; the units, backends and tools behind "More detail". */
export function RunCost({ run }: { run: Run }) {
  const cost = useRunCost(run.id);
  if (cost.isPending)
    return (
      <div className="px-4 pb-8 md:px-7">
        <Skeleton className="h-48" />
      </div>
    );
  if (cost.isError) return <LoadError error={cost.error} retry={() => void cost.refetch()} />;
  const c = cost.data;
  const pct = percentUsed(run.budget.max, c.total);
  const over = pct !== undefined && pct > 100;
  return (
    <div className="flex max-w-3xl flex-col gap-4 px-4 pb-8 md:px-7">
      <Card className="p-5">
        <div className="text-[11px] tracking-wide text-ink3 uppercase">Total for this run</div>
        <div className={cn('mt-1 text-3xl', c.total === null ? 'text-ink2' : 'font-mono')}>
          {formatSpend(c.total)}
        </div>
        <p className={cn('m-0 mt-1 text-sm', over ? 'font-medium text-bad' : 'text-ink2')}>
          {c.total === null
            ? 'The agents did not report what this cost. It is not shown as zero, and it is not estimated.'
            : over
              ? `${pct}% of the $${run.budget.max.amount} cap: over the cap.`
              : `${pct ?? 0}% of the $${run.budget.max.amount} cap.`}
        </p>
      </Card>
      <Card className="flex flex-col gap-6 p-5">
        <Breakdown title="By agent" rows={c.byAgent} empty="No agent has reported anything yet." />
        <Breakdown title="By phase" rows={c.byPhase} empty="This run has no phases." />
        {c.byPhase.length > 0 && c.total !== null && c.byPhase.every((r) => r.cost === null) && (
          <p className="m-0 -mt-3 text-xs text-ink3">
            The provider reported this run’s spend without saying which phase it belongs to.
          </p>
        )}
      </Card>
      <details className="rounded-card border border-line2 p-4">
        <summary className="cursor-pointer text-sm font-medium">More detail</summary>
        <div className="mt-4 flex flex-col gap-6">
          <Breakdown title="By backend" rows={c.byBackend} usage empty="Not reported." />
          <Breakdown title="By tool" rows={c.byTool} usage empty="Not reported." />
          <section aria-label="Usage">
            <h3 className="m-0 mb-2 text-[11px] font-normal tracking-wide text-ink3 uppercase">
              Usage as reported
            </h3>
            <p className="m-0 text-sm text-ink2">
              {c.usage.length ? c.usage.map(formatUsage).join(' · ') : 'Not reported.'}
            </p>
          </section>
        </div>
      </details>
    </div>
  );
}
