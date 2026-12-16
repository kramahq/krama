import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { Run } from '@kramahq/contract';
import { Search } from 'lucide-react';
import { useMemo } from 'react';
import { usePacks, useRuns } from '@/api/queries';
import { ALL_PROJECTS, useProject } from '@/app/project';
import { EmptyFigure } from '@/components/figures';
import { PhaseBar, RunStatusBadge } from '@/components/run-bits';
import {
  Button,
  Card,
  EmptyState,
  Gauge,
  Page,
  PageHeader,
  Segmented,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { formatSpend, percentUsed, relativeTime } from '@/lib/format';
import { RUN_STATUS } from '@/lib/status';
import { LoadError } from './errors';

type View = 'all' | 'active' | 'needs-you' | 'done' | 'failed';
const NEEDS_YOU: Run['status'][] = ['awaiting_decision', 'blocked', 'interrupted'];
// The list asks the server for its newest page; at this many, say that older runs are not shown.
const PAGE_SIZE = 100;

const inView = (r: Run, v: View): boolean =>
  v === 'all' ||
  (v === 'active' && RUN_STATUS[r.status].active) ||
  (v === 'needs-you' && NEEDS_YOU.includes(r.status)) ||
  (v === 'done' && (r.status === 'completed' || r.status === 'stopped')) ||
  (v === 'failed' && r.status === 'failed');

// The header and every row share these columns from `lg`; below that a row stacks.
const COLUMNS =
  'lg:grid lg:grid-cols-[minmax(0,2.4fr)_11rem_9rem_10rem_6rem] lg:items-center lg:gap-4';

function RunRow({ run, pack, project }: { run: Run; pack: string; project: string | undefined }) {
  const pct = percentUsed(run.budget.max, run.budget.spent);
  return (
    <Link
      to="/runs/$runId"
      params={{ runId: run.id }}
      className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 text-inherit no-underline transition-colors duration-150 last:border-0 hover:bg-hover ${COLUMNS}`}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {/* On a phone the ticket drops under a long title, so the title keeps the line. */}
        <div className="flex min-w-0 items-baseline gap-x-2 gap-y-0.5 max-lg:flex-wrap">
          <span className="truncate font-medium">{run.title}</span>
          {run.workItem?.ref && (
            <span className="measured shrink-0 rounded-md border border-line bg-panel px-1.5 text-xs text-ink2">
              {run.workItem.ref}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap gap-x-3 text-[13px] text-ink3">
          <span className="truncate">{pack}</span>
          {project && <span className="truncate">{project}</span>}
          <span>{run.mode === 'review' ? 'Review' : 'Autopilot'}</span>
        </div>
      </div>
      <div className="self-start justify-self-end lg:self-auto lg:justify-self-start">
        <RunStatusBadge status={run.status} run={run} />
      </div>
      <PhaseBar phases={run.phases} className="min-w-0 flex-1" />
      <div className="flex w-36 min-w-0 flex-col gap-1 justify-self-end lg:w-auto lg:justify-self-stretch">
        <div className="flex flex-wrap items-baseline justify-end gap-x-1.5 text-[13px] lg:justify-start">
          {/* Nothing reported is said in words, not drawn as a measured zero. */}
          <span className={run.budget.spent ? 'measured text-ink' : 'text-ink2'}>
            {formatSpend(run.budget.spent)}
          </span>
          {pct !== undefined && pct > 100 ? (
            <span className="text-bad">{pct}% over cap</span>
          ) : (
            <span className="text-ink3">of ${run.budget.max.amount}</span>
          )}
        </div>
        <Gauge percent={pct} label="Budget used" />
      </div>
      <div className="measured hidden text-right text-xs text-ink3 lg:block">
        {relativeTime(run.updatedAt)}
      </div>
    </Link>
  );
}

export function RunsPage() {
  const { view: viewParam, q } = useSearch({ from: '/runs' });
  const navigate = useNavigate({ from: '/runs' });
  const { selected, projects } = useProject();
  const runs = useRuns(selected === ALL_PROJECTS ? undefined : { project: selected });
  const packs = usePacks();

  const view =
    (['all', 'active', 'needs-you', 'done', 'failed'] as const).find((v) => v === viewParam) ??
    'all';
  const packName = useMemo(
    () => new Map((packs.data?.items ?? []).map((p) => [p.id, p.name])),
    [packs.data],
  );
  const projectName = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const all = runs.data?.items ?? [];
  const text = (q ?? '').trim().toLowerCase();
  const matches = (r: Run) =>
    !text ||
    r.title.toLowerCase().includes(text) ||
    (r.workItem?.ref ?? '').toLowerCase().includes(text);
  const visible = all.filter((r) => inView(r, view) && matches(r));
  const count = (v: View) => all.filter((r) => inView(r, v) && matches(r)).length;

  const needs = all.filter((r) => NEEDS_YOU.includes(r.status)).length;
  const active = all.filter((r) => RUN_STATUS[r.status].active).length;
  const header = (
    <PageHeader
      title="Runs"
      sub={runs.isLoading ? 'Loading…' : `${active} active${needs ? `, ${needs} need you` : ''}`}
    />
  );

  if (runs.isError)
    return (
      <Page>
        {header}
        <LoadError error={runs.error} retry={() => void runs.refetch()} />
      </Page>
    );

  const clear = () =>
    void navigate({ search: (p) => ({ ...p, view: undefined, q: undefined }), replace: true });

  return (
    <Page>
      {header}

      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="order-2 -mx-4 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0 lg:order-1">
            <Segmented<View>
              label="Show"
              value={view}
              onChange={(v) =>
                void navigate({ search: (p) => ({ ...p, view: v === 'all' ? undefined : v }) })
              }
              options={[
                { value: 'all', label: 'All', count: count('all') },
                { value: 'active', label: 'Active', count: count('active') },
                { value: 'needs-you', label: 'Needs you', count: count('needs-you') },
                { value: 'done', label: 'Done', count: count('done') },
                { value: 'failed', label: 'Failed', count: count('failed') },
              ]}
            />
          </div>
          <label className="relative order-1 w-full lg:order-2 lg:w-72">
            <span className="sr-only">Search runs</span>
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink3"
              aria-hidden
            />
            <input
              type="search"
              value={q ?? ''}
              onChange={(e) =>
                void navigate({
                  search: (p) => ({ ...p, q: e.target.value || undefined }),
                  replace: true,
                })
              }
              placeholder="Search title or ticket"
              // Room for the search mark; the rest of the field is styled globally.
              className="w-full pl-9"
            />
          </label>
        </div>

        <Card className="overflow-hidden">
          {runs.isLoading ? (
            <div className="flex flex-col gap-3 p-4">
              {[0, 1, 2, 3, 4].map((n) => (
                <Skeleton key={n} className="h-14" />
              ))}
            </div>
          ) : all.length === 0 ? (
            <EmptyState
              art={<EmptyFigure name="idle" />}
              title="No runs yet"
              action={
                <Link to="/runs/new" className={buttonStyle({ variant: 'primary' })}>
                  Start your first run
                </Link>
              }
            >
              A run is a piece of work you hand to a team of agents
            </EmptyState>
          ) : visible.length === 0 ? (
            <EmptyState
              title="No runs match"
              action={<Button onClick={clear}>Clear filters</Button>}
            >
              Nothing fits this view and search
            </EmptyState>
          ) : (
            <>
              <div className={`hidden border-b border-line px-4 py-2 ${COLUMNS}`} aria-hidden>
                <span className="label">Run</span>
                <span className="label">Status</span>
                <span className="label">Progress</span>
                <span className="label">Spend</span>
                <span className="label text-right">Updated</span>
              </div>
              <div className="flex flex-col">
                {visible.map((r) => (
                  <RunRow
                    key={r.id}
                    run={r}
                    pack={packName.get(r.pack.id) ?? r.pack.id}
                    project={r.projectId ? projectName.get(r.projectId) : undefined}
                  />
                ))}
              </div>
              {all.length >= PAGE_SIZE && (
                <div className="border-t border-line px-4 py-3 text-[13px] text-ink3">
                  Showing the newest 100 runs
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </Page>
  );
}
