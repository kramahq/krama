import { Link } from '@tanstack/react-router';
import type { Decision, Pack, Run } from '@kramahq/contract';
import { ArrowRight, Gauge as GaugeIcon, Inbox, Play, Plus } from 'lucide-react';
import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { useDecisions, useMe, useOrgUsage, usePacks, useRuns } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { GlassCard } from '@/components/liquid-glass';
import { KindIcon } from '@/components/decision-kind';
import { EmptyFigure } from '@/components/figures';
import { PhaseBar, RunStatusBadge } from '@/components/run-bits';
import {
  Button,
  Card,
  EmptyState,
  Notice,
  Page,
  PageHeader,
  Section,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { pluralise, relativeTime } from '@/lib/format';
import { formatQuota, percentOf, QUOTA_ROWS } from '@/lib/quotas';
import { isAdmin } from '@/lib/roles';
import { DECISION_KIND, RUN_STATUS } from '@/lib/status';

const SHOWN = 5;
const BLOCKING: Run['status'][] = ['awaiting_decision'];

/** Run-blocking first, then the oldest: the order a person should answer in. */
function queue(decisions: Decision[], runs: Map<string, Run>): Decision[] {
  const blocks = (d: Decision) =>
    d.runId && BLOCKING.includes(runs.get(d.runId)?.status ?? 'queued') ? 0 : 1;
  return [...decisions].sort(
    (a, b) => blocks(a) - blocks(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
}

const rowLink =
  'flex min-h-14 items-center gap-3 px-4 py-3 text-inherit no-underline transition-colors duration-150 hover:bg-hover';

/** One question waiting for a person. */
function NeedsRow({ decision: d, run }: { decision: Decision; run: Run | undefined }) {
  return (
    <Link to="/inbox" search={{ id: d.id }} className={rowLink}>
      <span className="tile">
        <KindIcon kind={d.kind} className="size-[18px]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{d.title}</span>
        <span className="truncate text-[13px] text-ink3">
          {DECISION_KIND[d.kind].label}
          {run ? `, for ${run.title}` : ''}
        </span>
      </span>
      <span className="shrink-0 text-[13px] text-ink3">{relativeTime(d.createdAt)}</span>
      <ArrowRight className="size-4 shrink-0 text-ink3" aria-hidden />
    </Link>
  );
}

function RunRow({ run, pack }: { run: Run; pack: string | undefined }) {
  return (
    <Link to="/runs/$runId" params={{ runId: run.id }} className={rowLink}>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate font-medium">{run.title}</span>
        <span className="flex items-center gap-3 text-[13px] text-ink3">
          {pack && <span className="truncate">{pack}</span>}
          <PhaseBar phases={run.phases} className="max-w-40 flex-1" />
        </span>
      </span>
      <RunStatusBadge status={run.status} run={run} />
    </Link>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return (
    <Card className="stagger flex flex-col divide-y divide-line overflow-hidden">{children}</Card>
  );
}

const loadingRows = (
  <Card className="flex flex-col gap-3 p-4">
    {[0, 1, 2].map((n) => (
      <Skeleton key={n} className="h-10" />
    ))}
  </Card>
);

/** A pack you can start from here, in one tap. */
function StartCard({ pack }: { pack: Pack }) {
  return (
    <Link
      to="/runs/new"
      search={{ pack: pack.id }}
      className="flex min-h-14 items-center gap-3 px-4 py-3 text-inherit no-underline transition-colors duration-150 hover:bg-hover"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{pack.name}</span>
        {pack.description && (
          <span className="line-clamp-2 text-[13px] text-ink3">{pack.description}</span>
        )}
      </span>
      <Plus className="size-4 shrink-0 text-ink3" aria-hidden />
    </Link>
  );
}

/** One widget: a name, a number read at a glance, a line about it, and the screen behind it. */
function Widget({
  to,
  label,
  icon,
  value,
  note,
  bar,
}: {
  to: string;
  label: string;
  icon: ReactNode;
  value: ReactNode;
  note: string;
  /** How full it is, 0 to 100, where there is a whole to be part of. */
  bar?: number | undefined;
}) {
  return (
    <Link
      to={to}
      className="group min-w-0 rounded-[28px] text-inherit no-underline outline-offset-4"
    >
      <GlassCard className="flex h-full min-h-36 flex-col p-4 transition-[scale] duration-300 ease-out group-hover:scale-[1.02] group-active:scale-[0.98] motion-reduce:scale-100! md:p-5">
        <span className="flex items-center gap-2 text-[13px] font-semibold [&_svg]:size-4">
          {icon}
          {label}
        </span>
        <span className="pt-4 pb-3 text-[40px] leading-none font-semibold tracking-[-0.03em] tabular-nums">
          {value}
        </span>
        {bar !== undefined && (
          <span
            className="mt-auto block h-1 overflow-hidden rounded-full bg-current/15"
            aria-hidden
          >
            <span
              className="block h-full rounded-full bg-current"
              style={{ width: `${Math.max(2, Math.min(100, bar))}%` }}
            />
          </span>
        )}
        <span
          className={cn(
            'truncate text-[13px] font-medium opacity-75',
            bar === undefined ? 'mt-auto' : 'mt-2',
          )}
        >
          {note}
        </span>
      </GlassCard>
    </Link>
  );
}

/** Today at a glance. */
function Widgets({
  waiting,
  working,
  next,
}: {
  waiting: number;
  working: Run[];
  next: Decision | undefined;
}) {
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const usage = useOrgUsage(admin ? me.data?.orgId : undefined);
  const phases = working.flatMap((r) => r.phases);
  const done = phases.filter((x) => x?.status === 'completed').length;
  const cost = QUOTA_ROWS.find((r) => r.key === 'runsPerDay');
  const spent = cost && usage.data ? usage.data.usage[cost.key] : undefined;
  const cap = cost && usage.data ? usage.data.limits[cost.key] : null;
  return (
    <div className={cn('mb-8 grid grid-cols-2 gap-3 md:gap-4', admin && 'md:grid-cols-3')}>
      <Widget
        to="/inbox"
        label="Needs you"
        icon={<Inbox aria-hidden />}
        value={waiting}
        note={next ? `Oldest ${relativeTime(next.createdAt)}` : 'All answered'}
      />
      <Widget
        to="/runs"
        label="Working now"
        icon={<Play aria-hidden />}
        value={working.length}
        note={phases.length ? `${done} of ${phases.length} steps done` : 'No runs are working'}
        bar={phases.length ? (done / phases.length) * 100 : undefined}
      />
      {admin && cost && (
        <div className="col-span-2 grid md:col-span-1">
          <Widget
            to="/usage"
            label={cost.label}
            icon={<GaugeIcon aria-hidden />}
            value={spent === undefined ? '…' : formatQuota(cost.unit, spent)}
            note={
              spent === undefined
                ? usage.isError
                  ? 'Not available'
                  : 'Loading'
                : cap === null
                  ? 'No limit'
                  : `of ${formatQuota(cost.unit, cap)}`
            }
            bar={cap && spent !== undefined ? percentOf(spent, cap) : undefined}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Where the app opens. It answers the three things a person comes for, in this order: what is waiting for me, what is
 * the team doing, and how do I start something. Everything an administrator manages is one level away, in the menu.
 */
export function HomePage() {
  const { selected, project } = useProject();
  const scope = selected === ALL_PROJECTS ? undefined : { project: selected };
  const pending = useDecisions({ status: ['pending'], ...scope });
  const runs = useRuns(scope);
  const packs = usePacks();

  const runById = useMemo(
    () => new Map((runs.data?.items ?? []).map((r) => [r.id, r])),
    [runs.data],
  );
  const packName = useMemo(
    () => new Map((packs.data?.items ?? []).map((p) => [p.id, p.name])),
    [packs.data],
  );
  const waiting = useMemo(() => queue(pending.data?.items ?? [], runById), [pending.data, runById]);
  const working = useMemo(
    () =>
      (runs.data?.items ?? [])
        .filter((r) => RUN_STATUS[r.status].active)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [runs.data],
  );
  const startable = useMemo(
    () =>
      (packs.data?.items ?? []).filter(
        (p) => (p.status === 'installed' || p.status === 'update_available') && p.engine.compatible,
      ),
    [packs.data],
  );

  const total = pending.data?.total ?? waiting.length;
  const sub =
    pending.isLoading || runs.isLoading
      ? 'Loading…'
      : `${total === 0 ? 'Nothing is waiting for you' : `${pluralise(total, 'thing')} ${total === 1 ? 'is' : 'are'} waiting for you`}, ${working.length === 0 ? 'no runs are working' : `${pluralise(working.length, 'run')} ${working.length === 1 ? 'is' : 'are'} working`}${project ? ` in ${project.name}` : ''}`;

  return (
    <Page>
      <PageHeader title="Home" sub={sub} />

      {!pending.isLoading && !runs.isLoading && !pending.isError && !runs.isError && (
        <Widgets
          waiting={total}
          working={working}
          next={[...waiting].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]}
        />
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:gap-6">
        <div className="flex min-w-0 flex-col gap-8">
          <Section
            title="Needs you"
            sub="A run stops at each of these until a person answers"
            action={
              total > SHOWN && (
                <LinkButton variant="ghost" size="sm">
                  <Link to="/inbox">All {total} in the Inbox</Link>
                </LinkButton>
              )
            }
          >
            {pending.isError ? (
              <Notice
                tone="bad"
                title="The Inbox did not load"
                action={
                  <Button size="sm" onClick={() => void pending.refetch()}>
                    Try again
                  </Button>
                }
              >
                {pending.error instanceof Error ? pending.error.message : undefined}
              </Notice>
            ) : pending.isLoading ? (
              loadingRows
            ) : waiting.length === 0 ? (
              <Card>
                <EmptyState art={<EmptyFigure name="clear" />} title="Nothing needs you">
                  When an agent has a question or work to review, it appears here and the run waits
                  for your answer
                </EmptyState>
              </Card>
            ) : (
              <Rows>
                {waiting.slice(0, SHOWN).map((d, i) => (
                  <div key={d.id} style={{ '--i': i } as CSSProperties}>
                    <NeedsRow decision={d} run={d.runId ? runById.get(d.runId) : undefined} />
                  </div>
                ))}
              </Rows>
            )}
          </Section>

          <Section
            title="Working now"
            action={
              <LinkButton variant="ghost" size="sm">
                <Link to="/runs">Every run</Link>
              </LinkButton>
            }
          >
            {runs.isError ? (
              <Notice
                tone="bad"
                title="The runs did not load"
                action={
                  <Button size="sm" onClick={() => void runs.refetch()}>
                    Try again
                  </Button>
                }
              >
                {runs.error instanceof Error ? runs.error.message : undefined}
              </Notice>
            ) : runs.isLoading ? (
              loadingRows
            ) : working.length === 0 ? (
              <Card>
                <EmptyState
                  art={<EmptyFigure name="idle" />}
                  title="No runs are working"
                  action={
                    <LinkButton variant="secondary">
                      <Link to="/runs/new">Start a run</Link>
                    </LinkButton>
                  }
                >
                  A run is a team of agents doing one piece of work. Describe the work and pick a
                  pack to start one
                </EmptyState>
              </Card>
            ) : (
              <Rows>
                {working.slice(0, SHOWN).map((r, i) => (
                  <div key={r.id} style={{ '--i': i } as CSSProperties}>
                    <RunRow run={r} pack={packName.get(r.pack.id)} />
                  </div>
                ))}
              </Rows>
            )}
          </Section>
        </div>

        <Section title="Start from a pack" sub="A pack is a ready-made team for one kind of work">
          {packs.isLoading ? (
            loadingRows
          ) : startable.length === 0 ? (
            <Card>
              <EmptyState
                title="No packs are installed"
                action={
                  <LinkButton variant="secondary">
                    <Link to="/packs">Browse packs</Link>
                  </LinkButton>
                }
              >
                Install one to give your runs a team
              </EmptyState>
            </Card>
          ) : (
            <Card className="flex flex-col divide-y divide-line overflow-hidden">
              {startable.slice(0, 6).map((p) => (
                <StartCard key={p.id} pack={p} />
              ))}
              <Link
                to="/packs"
                className="flex min-h-11 items-center gap-2 px-4 text-[13px] text-ink2 no-underline transition-colors duration-150 hover:bg-hover hover:text-ink"
              >
                All packs
                <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            </Card>
          )}
        </Section>
      </div>
    </Page>
  );
}
