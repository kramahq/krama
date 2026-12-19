import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { Decision, DecisionKind, Run } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { CheckCheck, Clock, FolderLock, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/api/client';
import { keys, useDecisions, useMe, useResolveDecision, useRuns } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { HandOver, SnoozeButton, SnoozedLine } from '@/components/decision-snooze';
import { KindIcon } from '@/components/decision-kind';
import { EmptyFigure } from '@/components/figures';
import { RunDeliverables } from '@/components/run-deliverables';
import { RichText } from '@/components/text';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Chip,
  Disclosure,
  EmptyState,
  Fact,
  Notice,
  PageHeader,
  RoleChip,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { answerBody } from '@/lib/decision-answer';
import { pluralise, relativeTime } from '@/lib/format';
import { DECISION_KIND, KIND_ORDER } from '@/lib/status';
import { LoadError } from './errors';

const BLOCKING: Run['status'][] = ['awaiting_decision'];

// The Inbox manages its own height, so it cannot sit in a <Page>; it uses the same recipe for its sides and width.
const CONTAINER = 'mx-auto w-full max-w-[80rem] px-4 md:px-6 lg:px-8';

// Both panes show side by side from this width; below it, one at a time.
const WIDE = '(min-width: 1024px)';

interface Item {
  decision: Decision;
  run: Run | undefined;
  /** A run is stopped until a person answers. */
  blocking: boolean;
}

/** Run-blocking first, then the ones that expire soonest, then newest. */
export function sortInbox(items: Item[]): Item[] {
  return [...items].sort((a, b) => {
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
    const da = a.decision.deadline ? Date.parse(a.decision.deadline) : Infinity;
    const db = b.decision.deadline ? Date.parse(b.decision.deadline) : Infinity;
    if (da !== db) return da - db;
    return Date.parse(b.decision.createdAt) - Date.parse(a.decision.createdAt);
  });
}

function deadlineLabel(d: Decision): { text: string; urgent: boolean; past: boolean } | undefined {
  if (!d.deadline) return undefined;
  const ms = Date.parse(d.deadline) - Date.now();
  if (ms <= 0) return { text: 'Expired', urgent: true, past: true };
  return { text: relativeTime(d.deadline), urgent: ms < 2 * 3_600_000, past: false };
}

const STATUS_WORDS: Record<Decision['status'], string> = {
  pending: 'Waiting',
  resolved: 'Answered',
  expired: 'Expired',
  canceled: 'Withdrawn',
};

const SEVERITY = {
  info: { tone: 'neutral', words: 'Note' },
  minor: { tone: 'info', words: 'Minor' },
  major: { tone: 'warn', words: 'Major' },
  blocker: { tone: 'bad', words: 'Blocker' },
} as const;

function Row({ item, active }: { item: Item; active: boolean }) {
  const { decision: d, run } = item;
  const dl = deadlineLabel(d);
  const need = d.need > 1 ? `${d.approvals?.length ?? 0}/${d.need}` : undefined;
  return (
    <Link
      to="/inbox"
      search={(prev) => ({ ...prev, id: d.id })}
      aria-current={active ? 'true' : undefined}
      className={cn(
        'relative flex gap-3 px-4 py-3 no-underline transition-colors duration-150 hover:bg-hover',
        active &&
          'bg-raised before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-full before:bg-ink',
      )}
    >
      {/* Amber means a run is stopped until a person answers. */}
      <span
        className={cn(
          'mt-0.5 grid size-8 shrink-0 place-items-center rounded-full',
          item.blocking ? 'bg-accent/20 text-warn' : 'bg-hover text-ink3',
        )}
      >
        <KindIcon kind={d.kind} className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2 text-[13px] text-ink3">
          <span className="font-medium text-ink2">{DECISION_KIND[d.kind].label}</span>
          {item.blocking && <Badge tone="warn">Blocks run</Badge>}
          <span className="ml-auto shrink-0">{relativeTime(d.createdAt)}</span>
        </span>
        <span className="line-clamp-2 text-sm font-medium text-ink">{d.title}</span>
        <span className="flex items-center gap-3 text-[13px] text-ink3">
          <span className="min-w-0 flex-1 truncate">
            {run?.title ?? (d.runId ? 'Run' : 'Not tied to a run')}
          </span>
          {need && (
            <span className="inline-flex shrink-0 items-center gap-1">
              <Users className="size-3.5" aria-hidden />
              <span className="measured">{need}</span>
              <span className="sr-only"> approvals</span>
            </span>
          )}
          {dl && (
            <span
              className={cn('inline-flex shrink-0 items-center gap-1', dl.urgent && 'text-warn')}
            >
              <Clock className="size-3.5" aria-hidden />
              {dl.text}
            </span>
          )}
        </span>
      </span>
    </Link>
  );
}

// Rendered with `key={decision.id}` by the page, so choosing another decision starts with a clean form.
function Detail({
  decision: d,
  run,
  onAnswered,
}: {
  decision: Decision;
  run: Run | undefined;
  /** Called once the answer is saved, to move on to what is next. */
  onAnswered: () => void;
}) {
  const me = useMe();
  const resolve = useResolveDecision();
  const toast = useToast();
  const [choice, setChoice] = useState<string | undefined>(undefined);
  const [note, setNote] = useState('');
  const pending = d.status === 'pending';
  const option = d.options.find((o) => o.id === choice);
  const mine = d.approvals?.some((a) => a.by.id === me.data?.id) ?? false;
  const approvals = d.approvals ?? [];
  const missing = Math.max(0, d.need - approvals.length);

  const needsNote = !!option?.input?.required && note.trim() === '';

  function confirm() {
    if (!option) return;
    resolve.mutate(
      { id: d.id, body: answerBody(d, option, note) },
      {
        onSuccess: () => {
          toast.ok(`${option.label}`, option.effect);
          onAnswered();
        },
        onError: (e) =>
          toast.error(
            e instanceof ApiError && e.code === 'decision_resolved'
              ? 'Someone already resolved this'
              : 'Could not save your answer',
            e.message,
          ),
      },
    );
  }

  const dl = deadlineLabel(d);
  const why = !option
    ? 'Pick one of the answers above'
    : needsNote && option.input
      ? `Fill in "${option.input.label}" to confirm`
      : option.effect;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 pb-4 lg:px-8 lg:py-6">
      <div className="lg:hidden">
        <BackLink>
          <Link to="/inbox" search={(p) => ({ ...p, id: undefined })}>
            Inbox
          </Link>
        </BackLink>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-ink3">
          <Badge>
            <KindIcon kind={d.kind} className="size-3.5" />
            {DECISION_KIND[d.kind].label}
          </Badge>
          {!pending && (
            <Badge tone={d.status === 'resolved' ? 'ok' : 'neutral'}>
              {STATUS_WORDS[d.status]}
            </Badge>
          )}
          <span>{relativeTime(d.createdAt)}</span>
          {dl && pending && (
            <span className={cn(dl.urgent && 'font-medium text-warn')}>
              {dl.past
                ? d.onTimeout === 'expire'
                  ? 'Expired'
                  : 'Overdue'
                : `${d.onTimeout === 'expire' ? 'Expires' : 'Due'} ${dl.text}`}
            </span>
          )}
        </div>
        <h2 className="m-0 text-xl leading-7 font-medium tracking-[-0.01em]">{d.title}</h2>
        {run && (
          <div className="text-sm text-ink2">
            For{' '}
            <Link
              to="/runs/$runId"
              params={{ runId: run.id }}
              className="font-medium text-ink underline decoration-line2 underline-offset-4 transition-colors duration-150 hover:decoration-ink"
            >
              {run.title}
            </Link>
            {d.phaseId && (
              <>
                , phase <span className="measured text-[13px]">{d.phaseId}</span>
              </>
            )}
          </div>
        )}
      </div>

      <SnoozedLine decision={d} className="-mt-3" />

      <RichText text={d.question} className="text-[15px] leading-relaxed text-ink" />

      {d.access && (
        <Card className="flex flex-col gap-4 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <FolderLock className="size-4 text-ink3" aria-hidden />
            Folder access
          </div>
          <dl className="m-0 grid gap-4 sm:grid-cols-3">
            <Fact label="Path">
              <span className="measured break-all whitespace-normal">{d.access.path}</span>
            </Fact>
            <Fact label="Agent">
              <RoleChip role={d.access.agent} />
            </Fact>
            {d.access.mode && (
              <Fact label="Wants to">
                {d.access.mode === 'write' ? 'change this' : 'read this'}
              </Fact>
            )}
          </dl>
        </Card>
      )}

      {d.context?.summary && (
        <Card className="flex flex-col gap-2 p-4">
          <div className="label">Summary</div>
          <RichText text={d.context.summary} className="text-sm" />
        </Card>
      )}

      {!!d.context?.findings?.length && (
        <div className="flex flex-col gap-2">
          <div className="label">{pluralise(d.context.findings.length, 'finding')}</div>
          <Card className="flex flex-col divide-y divide-line">
            {d.context.findings.map((f, i) => (
              <div key={i} className="flex flex-col gap-1.5 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={SEVERITY[f.severity].tone}>{SEVERITY[f.severity].words}</Badge>
                  <span className="text-sm font-medium">{f.title}</span>
                </div>
                {f.detail && <div className="text-[13px] text-ink2">{f.detail}</div>}
              </div>
            ))}
          </Card>
        </div>
      )}

      {d.runId && <RunDeliverables runId={d.runId} artifactIds={d.context?.artifacts} />}

      {d.need > 1 && (
        <Card className="flex flex-col gap-2 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Users className="size-4 text-ink3" aria-hidden />
            <span>{`${approvals.length} of ${d.need} approvals`}</span>
          </div>
          {approvals.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-ink2">
              {approvals.map((a, i) => (
                <li key={i} className="flex flex-wrap items-center gap-x-2">
                  <CheckCheck className="size-3.5 text-ok" aria-hidden />
                  <span>
                    {a.by.name ?? a.by.id} chose{' '}
                    <span className="font-medium text-ink">
                      {d.options.find((o) => o.id === a.optionId)?.label ?? a.optionId}
                    </span>
                  </span>
                  <span className="text-ink3">{relativeTime(a.at)}</span>
                </li>
              ))}
            </ul>
          )}
          {pending && missing > 0 && (
            <div className="text-[13px] text-ink3">
              Waiting for {pluralise(missing, 'more approver')}
            </div>
          )}
        </Card>
      )}

      {pending ? (
        mine ? (
          <Notice>
            You already answered this. It stays here until the other{' '}
            {pluralise(missing, 'approver')} {missing === 1 ? 'has' : 'have'} answered.
          </Notice>
        ) : (
          <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend className="label mb-2 p-0">Your answer</legend>
            {d.options.map((o) => (
              <label
                key={o.id}
                className="flex cursor-pointer items-start gap-3 rounded-control border border-line2 bg-raised p-3 transition-colors duration-150 hover:bg-hover has-[:checked]:border-ink has-[:checked]:bg-hover"
              >
                <input
                  type="radio"
                  name={`opt-${d.id}`}
                  checked={o.id === choice}
                  onChange={() => {
                    // A note written for one answer does not belong to another.
                    if (o.id !== choice) setNote('');
                    setChoice(o.id);
                  }}
                  className="mt-1"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className={cn('text-sm font-medium', o.style === 'danger' && 'text-bad')}>
                    {o.label}
                  </span>
                  {o.effect && <span className="text-[13px] text-ink2">{o.effect}</span>}
                </span>
              </label>
            ))}
            {option?.input && (
              <label className="mt-2 flex flex-col gap-1.5">
                <span className="text-[13px] font-medium">
                  {option.input.label}
                  {option.input.required && <span className="text-bad"> *</span>}
                </span>
                {option.input.kind === 'choice' && option.input.choices ? (
                  <select value={note} onChange={(e) => setNote(e.target.value)} className="w-full">
                    <option value="">Choose…</option>
                    {option.input.choices.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                ) : (
                  <textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    rows={3}
                    className="w-full"
                    placeholder={
                      option.input.kind === 'markdown' ? 'You can use **bold** and lists' : ''
                    }
                  />
                )}
              </label>
            )}
            {/* On a phone the answer stays in reach while the question scrolls above it. */}
            <div className="sticky bottom-0 z-10 -mx-4 mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-bg px-4 py-3 md:-mx-6 md:px-6 lg:static lg:mx-0 lg:border-0 lg:bg-transparent lg:p-0">
              <Button
                size="lg"
                className="max-sm:w-full"
                variant={option?.style === 'danger' ? 'danger' : 'primary'}
                disabled={!option || needsNote}
                busy={resolve.isPending}
                onClick={confirm}
              >
                {option ? `Confirm: ${option.label}` : 'Choose an answer'}
              </Button>
              <SnoozeButton decision={d} size="lg" side="top" />
              {why && <span className="min-w-0 flex-1 text-[13px] text-ink2">{why}</span>}
            </div>
          </fieldset>
        )
      ) : (
        d.resolution && (
          <Card className="flex flex-col gap-2 p-4">
            <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
              <span className="font-medium">
                {d.options.find((o) => o.id === d.resolution?.optionId)?.label ??
                  d.resolution.optionId}
              </span>
              <span className="text-ink2">by {d.resolution.by.name ?? d.resolution.by.id}</span>
              <span className="text-[13px] text-ink3">{relativeTime(d.resolution.at)}</span>
            </div>
            {d.resolution.input && (
              <RichText text={d.resolution.input} className="text-sm text-ink2" />
            )}
          </Card>
        )
      )}
      <HandOver decision={d} />
    </div>
  );
}

const detailLoading = (
  <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 lg:px-8 lg:py-6">
    <Skeleton className="h-5 w-40" />
    <Skeleton className="h-7 w-3/4" />
    <Skeleton className="h-20" />
    <Skeleton className="h-32" />
  </div>
);

export function InboxPage() {
  const search = useSearch({ from: '/inbox' });
  const navigate = useNavigate({ from: '/inbox' });
  const { selected: projectId } = useProject();
  // What is snoozed is not asked for in the default view; it is one step away, under "Snoozed".
  const pending = useDecisions({ status: ['pending'], deferred: false });
  const snoozedList = useDecisions({ status: ['pending'], deferred: true });
  const [showSnoozed, setShowSnoozed] = useState(false);
  const runs = useRuns();

  const byId = useMemo(() => new Map((runs.data?.items ?? []).map((r) => [r.id, r])), [runs.data]);
  const toItems = useCallback(
    (list: readonly Decision[] | undefined): Item[] =>
      (list ?? [])
        .map((decision) => {
          const run = decision.runId ? byId.get(decision.runId) : undefined;
          return { decision, run, blocking: !!run && BLOCKING.includes(run.status) };
        })
        // A project narrows what you see. Decisions that belong to no run (a pack to install) always show.
        .filter((i) => projectId === ALL_PROJECTS || !i.run || i.run.projectId === projectId),
    [byId, projectId],
  );
  const all = useMemo(() => toItems(pending.data?.items), [pending.data, toItems]);
  const snoozedAll = useMemo(() => toItems(snoozedList.data?.items), [snoozedList.data, toItems]);

  const counts = useMemo(() => {
    const c = new Map<DecisionKind, number>();
    for (const i of all) c.set(i.decision.kind, (c.get(i.decision.kind) ?? 0) + 1);
    return c;
  }, [all]);

  const kind = KIND_ORDER.find((k) => k === search.kind);
  const items = useMemo(
    () => sortInbox(all.filter((i) => !kind || i.decision.kind === kind)),
    [all, kind],
  );
  const snoozed = useMemo(
    () => sortInbox(snoozedAll.filter((i) => !kind || i.decision.kind === kind)),
    [snoozedAll, kind],
  );
  const blockingCount = all.filter((i) => i.blocking).length;

  const selectedItem = [...items, ...snoozed].find((i) => i.decision.id === search.id);
  // A link can point at something already resolved; it is not in the pending list, so fetch it.
  const lone = useQuery({
    queryKey: keys.decisions({ status: ['one'], q: search.id }),
    queryFn: () => api.decisions.get(search.id!),
    enabled: !!search.id && !selectedItem && !pending.isLoading,
  });
  const detail: Item | undefined =
    selectedItem ??
    (lone.data
      ? {
          decision: lone.data,
          run: lone.data.runId ? byId.get(lone.data.runId) : undefined,
          blocking: false,
        }
      : undefined);

  // When both panes show, the first item is open by default; when the open one is answered, the next takes its place.
  useEffect(() => {
    if (pending.isLoading || search.id) return;
    const first = items[0];
    if (first && window.matchMedia(WIDE).matches)
      void navigate({ search: (p) => ({ ...p, id: first.decision.id }), replace: true });
  }, [items, search.id, pending.isLoading, navigate]);

  /** After an answer: the next item on a wide screen, back to the list on a narrow one. */
  function moveOn(answered: string) {
    const next = items.find((i) => i.decision.id !== answered);
    if (next && window.matchMedia(WIDE).matches)
      void navigate({ search: (p) => ({ ...p, id: next.decision.id }), replace: true });
    else void navigate({ search: (p) => ({ ...p, id: undefined }), replace: true });
  }

  const sub = pending.isError
    ? undefined
    : pending.isLoading
      ? 'Loading…'
      : all.length === 0
        ? snoozedAll.length > 0
          ? 'Nothing is waiting for you right now'
          : 'Nothing is waiting for you'
        : `${all.length} waiting${blockingCount ? ` · ${blockingCount} ${blockingCount === 1 ? 'is' : 'are'} holding a run up` : ''}`;

  // With nothing waiting there is nothing to choose from, unless the address names a decision (an old link).
  const nothing =
    !pending.isLoading &&
    !pending.isError &&
    all.length === 0 &&
    snoozedAll.length === 0 &&
    !search.id;
  const showChips = !pending.isError && (pending.isLoading || all.length > 0);

  let body;
  if (pending.isError) {
    body = (
      <div className="flex flex-1 items-center justify-center">
        <LoadError error={pending.error} retry={() => void pending.refetch()} />
      </div>
    );
  } else if (nothing) {
    body = (
      <Card className="flex flex-1 items-center justify-center">
        <EmptyState
          art={<EmptyFigure name="clear" />}
          title="All clear"
          action={
            <Link to="/runs" className={buttonStyle()}>
              See what is running
            </Link>
          }
        >
          When an agent needs you, it shows up here and the run waits for your answer
        </EmptyState>
      </Card>
    );
  } else {
    body = (
      <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(20rem,24rem)_minmax(0,1fr)] lg:overflow-hidden lg:rounded-card lg:border lg:border-line lg:bg-raised">
        <div
          className={cn(
            'scroll-thin min-h-0 overflow-y-auto lg:border-r lg:border-line lg:bg-panel',
            search.id && 'max-lg:hidden',
          )}
        >
          {pending.isLoading ? (
            <div className="flex flex-col gap-3 p-4">
              {[0, 1, 2, 3].map((n) => (
                <Skeleton key={n} className="h-[4.5rem]" />
              ))}
            </div>
          ) : items.length === 0 ? (
            kind ? (
              <EmptyState
                icon={<CheckCheck aria-hidden />}
                title="Nothing of this kind"
                action={
                  <Button
                    onClick={() => void navigate({ search: (p) => ({ ...p, kind: undefined }) })}
                  >
                    Show all
                  </Button>
                }
              >
                No waiting item is of this kind
              </EmptyState>
            ) : (
              <EmptyState icon={<CheckCheck aria-hidden />} title="Nothing else is waiting">
                When an agent needs you, it shows up here
              </EmptyState>
            )
          ) : (
            <ul className="m-0 list-none divide-y divide-line p-0 max-lg:overflow-hidden max-lg:rounded-card max-lg:border max-lg:border-line max-lg:bg-raised">
              {items.map((i) => (
                <li key={i.decision.id}>
                  <Row item={i} active={i.decision.id === search.id} />
                </li>
              ))}
            </ul>
          )}
          {snoozedAll.length > 0 && (
            <Disclosure
              quiet
              title={`Snoozed (${snoozedAll.length})`}
              open={showSnoozed}
              onOpenChange={setShowSnoozed}
              className="px-4 py-3"
            >
              {showSnoozed && (
                <ul className="m-0 mt-2 list-none divide-y divide-line overflow-hidden rounded-card border border-line bg-raised p-0">
                  {snoozed.map((i) => (
                    <li key={i.decision.id}>
                      <Row item={i} active={i.decision.id === search.id} />
                    </li>
                  ))}
                </ul>
              )}
            </Disclosure>
          )}
        </div>

        <section
          aria-label="Decision"
          className={cn(
            // Below lg the pane reaches the screen edges so its sticky answer row can too.
            'scroll-thin min-h-0 overflow-y-auto max-lg:-mx-4 max-lg:px-4 md:max-lg:-mx-6 md:max-lg:px-6',
            !search.id && 'max-lg:hidden',
          )}
        >
          {detail ? (
            <Detail
              key={detail.decision.id}
              decision={detail.decision}
              run={detail.run}
              onAnswered={() => moveOn(detail.decision.id)}
            />
          ) : lone.isError ? (
            <LoadError error={lone.error} />
          ) : search.id && (pending.isLoading || lone.isLoading) ? (
            detailLoading
          ) : (
            !pending.isLoading &&
            items.length > 0 && (
              <EmptyState title="Choose something from the list" className="h-full justify-center">
                Each item says what is being asked and what every answer will do
              </EmptyState>
            )
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={CONTAINER}>
        <PageHeader title="Inbox" sub={sub} className="pb-4" />
        {showChips && (
          <div
            role="group"
            aria-label="Filter by kind"
            className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-4 [scrollbar-width:none] md:mx-0 md:px-0 lg:flex-wrap"
          >
            <Chip
              active={!kind}
              count={all.length}
              onClick={() => void navigate({ search: (p) => ({ ...p, kind: undefined }) })}
            >
              All
            </Chip>
            {KIND_ORDER.filter((k) => counts.get(k)).map((k) => (
              <Chip
                key={k}
                active={kind === k}
                count={counts.get(k)}
                title={DECISION_KIND[k].hint}
                onClick={() => void navigate({ search: (p) => ({ ...p, kind: k }) })}
              >
                {DECISION_KIND[k].label}
              </Chip>
            ))}
          </div>
        )}
      </div>
      <div className={cn(CONTAINER, 'flex min-h-0 flex-1 pb-4 lg:pb-6')}>{body}</div>
    </div>
  );
}
