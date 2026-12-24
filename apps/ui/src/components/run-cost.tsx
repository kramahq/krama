import type { Run, RunCost as Cost } from '@kramahq/contract';
import { Table, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/base/table';
import { formatSpend, formatUsage, percentUsed } from '@/lib/format';
import { cn } from '@/lib/cn';
import { useRunCost } from '@/lib/run-files';
import { Button, Card, Disclosure, Notice, Skeleton } from './ui/primitives';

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
    <section aria-label={title} className="flex flex-col gap-1">
      <h3 className="label m-0">{title}</h3>
      {rows.length === 0 ? (
        <p className="m-0 py-1 text-sm text-ink3">{empty}</p>
      ) : (
        <Table>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableHead
                  scope="row"
                  className="whitespace-normal py-2 pr-3 text-left font-medium"
                >
                  {r.label}
                  {usage && r.usage.length > 0 && (
                    <span className="measured block text-xs font-normal text-ink3">
                      {r.usage.map(formatUsage).join(', ')}
                    </span>
                  )}
                </TableHead>
                <TableCell
                  className={cn(
                    'py-2 text-right align-top whitespace-nowrap',
                    r.cost === null ? 'text-ink3' : 'measured',
                  )}
                >
                  {formatSpend(r.cost)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** What the run cost: the total and who and what it went on; the units, backends and tools behind "More detail". */
export function RunCost({ run }: { run: Run }) {
  const cost = useRunCost(run.id);
  if (cost.isPending)
    return (
      <div className="flex max-w-3xl flex-col gap-4">
        <Skeleton className="h-28 rounded-card" />
        <Skeleton className="h-48 rounded-card" />
      </div>
    );
  if (cost.isError)
    return (
      <Notice
        tone="bad"
        title="The cost of this run did not load"
        className="max-w-3xl"
        action={
          <Button size="sm" onClick={() => void cost.refetch()}>
            Try again
          </Button>
        }
      >
        {cost.error.message}
      </Notice>
    );
  const c = cost.data;
  const pct = percentUsed(run.budget.max, c.total);
  const over = pct !== undefined && pct > 100;
  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <Card className="flex flex-col gap-1 p-4">
        <div className="label">Total for this run</div>
        <div
          className={cn(
            'font-medium',
            c.total === null ? 'text-xl text-ink2' : 'measured text-3xl',
          )}
        >
          {formatSpend(c.total)}
        </div>
        <p className={cn('m-0 text-sm', over ? 'font-medium text-bad' : 'text-ink2')}>
          {c.total === null
            ? 'The agents did not report what this cost. It is not shown as zero, and it is not estimated.'
            : over
              ? `${pct}% of the $${run.budget.max.amount} cap: over the cap.`
              : `${pct ?? 0}% of the $${run.budget.max.amount} cap.`}
        </p>
      </Card>
      <Card className="flex flex-col gap-6 p-4">
        <Breakdown
          title="By agent"
          rows={c.byAgent}
          usage
          empty="No agent has reported anything yet."
        />
        {c.byPhase.length > 0 && c.byPhase.every((r) => r.cost === null) ? (
          // Four rows of "not reported" say less than one sentence.
          <section aria-label="By phase" className="flex flex-col gap-1">
            <h3 className="label m-0">By phase</h3>
            <p className="m-0 py-1 text-sm text-ink2">
              Spend is not split by phase for this run. The total and the split by agent above are
              what was reported.
            </p>
          </section>
        ) : (
          <Breakdown title="By phase" rows={c.byPhase} empty="This run has no phases." />
        )}
      </Card>
      <Disclosure title="More detail" summary="Backends, tools and usage as reported">
        <Card className="flex flex-col gap-6 p-4">
          <Breakdown title="By backend" rows={c.byBackend} usage empty="Not reported." />
          <Breakdown title="By tool" rows={c.byTool} usage empty="Not reported." />
          <section aria-label="Usage" className="flex flex-col gap-1">
            <h3 className="label m-0">Usage as reported</h3>
            <p className="measured m-0 text-sm text-ink2">
              {c.usage.length ? c.usage.map(formatUsage).join(', ') : 'Not reported.'}
            </p>
          </section>
        </Card>
      </Disclosure>
    </div>
  );
}
