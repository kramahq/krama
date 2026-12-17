import type { Decision } from '@kramahq/contract';
import { CheckCircle2, CircleSlash, Clock, XCircle } from 'lucide-react';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { RichText } from './text';
import { Card, Disclosure } from './ui/primitives';

const when = (iso: string | undefined) =>
  iso
    ? new Date(iso).toLocaleString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : undefined;

/** One past question: what was asked, what was chosen, the note, who and when; the whole question one step away. */
function Answered({ d }: { d: Decision }) {
  const option = d.resolution ? d.options.find((o) => o.id === d.resolution!.optionId) : undefined;
  const closedAt = d.resolution?.at ?? d.resolvedAt;
  const declined = option?.style === 'danger';
  const Icon =
    d.status === 'expired'
      ? Clock
      : d.status === 'canceled'
        ? CircleSlash
        : declined
          ? XCircle
          : CheckCircle2;
  const outcome =
    d.status === 'expired'
      ? 'Expired without an answer'
      : d.status === 'canceled'
        ? 'Withdrawn before anyone answered'
        : (option?.label ?? d.resolution?.optionId ?? 'Answered');
  const by = d.resolution ? (d.resolution.by.name ?? d.resolution.by.id) : undefined;
  return (
    <li className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-t border-line py-3 first:border-0 first:pt-0 last:pb-0">
      <Icon
        className={cn(
          'mt-0.5 size-4',
          d.status === 'resolved' && !declined ? 'text-ok' : 'text-ink3',
        )}
        aria-hidden
      />
      <div className="flex min-w-0 flex-col gap-1">
        <div className="text-sm font-medium break-words">{d.title}</div>
        <div
          className={cn('text-sm break-words', d.status === 'resolved' ? 'text-ink' : 'text-ink2')}
        >
          {outcome}
        </div>
        {d.resolution?.input && (
          <RichText
            text={d.resolution.input}
            className="border-l-2 border-line2 pl-2.5 text-[13px] break-words text-ink2"
          />
        )}
        <div className="text-[13px] text-ink3">
          {by && <>{by}, </>}
          {closedAt ? (
            <time dateTime={closedAt} title={when(closedAt)}>
              {relativeTime(closedAt)}
            </time>
          ) : (
            <time dateTime={d.createdAt} title={when(d.createdAt)}>
              asked {relativeTime(d.createdAt)}
            </time>
          )}
        </div>
        {d.question && (
          <Disclosure quiet title="The full question">
            <RichText text={d.question} className="text-[13px] break-words text-ink2" />
          </Disclosure>
        )}
      </div>
    </li>
  );
}

/** What the run asked people and what they decided, oldest first. Nothing at all while nothing has been answered. */
export function RunApprovals({ decisions }: { decisions: readonly Decision[] }) {
  const past = decisions
    .filter((d) => d.status !== 'pending')
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (past.length === 0) return null;
  return (
    <Card className="flex flex-col gap-3 p-4" role="region" aria-label="Approvals">
      <h2 className="label m-0">Approvals</h2>
      <ul className="m-0 flex list-none flex-col p-0">
        {past.map((d) => (
          <Answered key={d.id} d={d} />
        ))}
      </ul>
    </Card>
  );
}
