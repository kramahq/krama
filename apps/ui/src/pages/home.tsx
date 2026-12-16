import { Link } from '@tanstack/react-router';
import type { Decision, Pack, Run } from '@kramahq/contract';
import { ArrowRight, Plus } from 'lucide-react';
import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { useDecisions, usePacks, useRuns } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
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
  buttonStyle,
} from '@/components/ui/primitives';
import { pluralise, relativeTime } from '@/lib/format';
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

/** One question waiting for a person. The amber edge is the app's mark for "this is yours". */
function NeedsRow({ decision: d, run }: { decision: Decision; run: Run | undefined }) {
  return (
    <Link to="/inbox" search={{ id: d.id }} className={rowLink}>
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent/20 text-warn">
        <KindIcon kind={d.kind} className="size-4" />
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

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:gap-10">
        <div className="flex min-w-0 flex-col gap-8">
          <Section
            title="Needs you"
            sub="A run stops at each of these until a person answers"
            action={
              total > SHOWN && (
                <Link to="/inbox" className={buttonStyle({ variant: 'ghost', size: 'sm' })}>
                  All {total} in the Inbox
                </Link>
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
              <Link to="/runs" className={buttonStyle({ variant: 'ghost', size: 'sm' })}>
                Every run
              </Link>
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
                    <Link to="/runs/new" className={buttonStyle({ variant: 'secondary' })}>
                      Start a run
                    </Link>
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
                  <Link to="/packs" className={buttonStyle({ variant: 'secondary' })}>
                    Browse packs
                  </Link>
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
