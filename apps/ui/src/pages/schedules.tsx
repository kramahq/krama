import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Schedule } from '@kramahq/contract';
import { ArrowLeft, CalendarClock, Plus } from 'lucide-react';
import { useMemo } from 'react';
import {
  useMe,
  usePacks,
  useProjects,
  useSchedule,
  useScheduleRuns,
  useSchedules,
} from '@/api/queries';
import { RunStatusBadge } from '@/components/run-bits';
import {
  ProposedNote,
  ScheduleActions,
  ScheduleStatusBadge,
  WaitingNote,
} from '@/components/schedule-bits';
import {
  Button,
  Card,
  EmptyState,
  Fact,
  PageHeader,
  Segmented,
  Skeleton,
} from '@/components/ui/primitives';
import { formatMoney, pluralise, relativeTime } from '@/lib/format';
import { isAdmin } from '@/lib/runners';
import {
  describeOffline,
  describeTarget,
  describeTrigger,
  formatWhen,
  MISSED_LABEL,
  offlineDetails,
  OVERLAP_LABEL,
} from '@/lib/schedule';
import { RUN_STATUS } from '@/lib/status';
import { LoadError } from './errors';

type View = 'all' | 'active' | 'paused' | 'proposed' | 'problem';
const VIEWS: readonly View[] = ['all', 'active', 'paused', 'proposed', 'problem'];

const inView = (s: Schedule, v: View): boolean =>
  v === 'all' ||
  (v === 'problem' ? s.status === 'error' || s.status === 'budget_exhausted' : s.status === v);

/** When it runs next, in words. A schedule that is not active has no next time. */
function nextText(s: Schedule): string {
  if (s.status === 'proposed') return 'Will not run until it is confirmed';
  if (s.nextFireAt) return `Next run ${relativeTime(s.nextFireAt)}`;
  if (s.trigger.type === 'webhook') return 'Runs when its webhook is called';
  if (s.trigger.type === 'event') return 'Runs when a matching event arrives';
  return 'No run is scheduled';
}

function LastRun({ schedule: s }: { schedule: Schedule }) {
  if (!s.lastRun) return <span>Not run yet</span>;
  return (
    <span>
      Last run:{' '}
      <Link to="/runs/$runId" params={{ runId: s.lastRun.runId }} className="text-ink2 underline">
        {RUN_STATUS[s.lastRun.status].label}, {relativeTime(s.lastRun.at)}
      </Link>
    </span>
  );
}

function ScheduleRow({
  schedule: s,
  pack,
  project,
}: {
  schedule: Schedule;
  pack: string;
  project: string | undefined;
}) {
  return (
    <li className="flex flex-col gap-2.5 border-b border-line px-4 py-3.5 md:px-7">
      <div className="grid gap-x-4 gap-y-1.5 md:grid-cols-[minmax(0,2fr)_minmax(0,1.6fr)_110px_minmax(0,1.5fr)]">
        <div className="min-w-0">
          <Link
            to="/schedules/$scheduleId"
            params={{ scheduleId: s.id }}
            className="block truncate font-medium text-ink no-underline hover:underline"
          >
            {s.name}
          </Link>
          <div className="mt-0.5 truncate text-xs text-ink3">
            {pack}
            {project && ` · ${project}`}
          </div>
        </div>
        <div className="min-w-0 text-sm text-ink2 [overflow-wrap:anywhere]">
          {describeTrigger(s.trigger)}
        </div>
        <div>
          <ScheduleStatusBadge status={s.status} />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-ink3">
          <span>{nextText(s)}</span>
          <LastRun schedule={s} />
        </div>
      </div>
      {s.status === 'proposed' && <ProposedNote />}
      <WaitingNote schedule={s} />
      <ScheduleActions schedule={s} />
    </li>
  );
}

export function SchedulesPage() {
  const { view: viewParam } = useSearch({ from: '/schedules' });
  const navigate = useNavigate({ from: '/schedules' });
  const schedules = useSchedules();
  const packs = usePacks();
  const projects = useProjects();

  const view = VIEWS.find((v) => v === viewParam) ?? 'all';
  const packName = useMemo(
    () => new Map((packs.data?.items ?? []).map((p) => [p.id, p.name])),
    [packs.data],
  );
  const projectName = useMemo(
    () => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])),
    [projects.data],
  );

  if (schedules.isError)
    return <LoadError error={schedules.error} retry={() => void schedules.refetch()} />;

  const all = (schedules.data?.items ?? []) as Schedule[];
  const visible = all.filter((s) => inView(s, view));
  const count = (v: View) => all.filter((s) => inView(s, v)).length;
  const waiting = count('proposed');

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        title="Schedules"
        sub={
          schedules.isLoading
            ? 'Loading…'
            : `${count('active')} active${waiting ? ` · ${waiting} waiting for you` : ''}`
        }
      >
        <Link to="/schedules/new" className="no-underline">
          <Button variant="primary">
            <Plus className="size-4" aria-hidden /> New schedule
          </Button>
        </Link>
      </PageHeader>

      <div className="flex flex-wrap items-center gap-3 px-4 pb-3.5 md:px-7">
        <Segmented<View>
          label="Show"
          value={view}
          onChange={(v) =>
            void navigate({ search: (p) => ({ ...p, view: v === 'all' ? undefined : v }) })
          }
          options={[
            { value: 'all', label: 'All', count: count('all') },
            { value: 'active', label: 'Active', count: count('active') },
            { value: 'paused', label: 'Paused', count: count('paused') },
            { value: 'proposed', label: 'Proposed', count: count('proposed') },
            { value: 'problem', label: 'Needs attention', count: count('problem') },
          ]}
        />
      </div>

      <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,1.6fr)_110px_minmax(0,1.5fr)] gap-x-4 border-y border-line bg-panel px-7 py-2 text-[11px] tracking-wide text-ink3 uppercase md:grid">
        <span>Schedule</span>
        <span>When</span>
        <span>Status</span>
        <span>Next and last run</span>
      </div>

      <div className="flex-1 border-t border-line bg-raised md:border-t-0">
        {schedules.isLoading ? (
          <div className="flex flex-col gap-3 p-5">
            {[0, 1, 2, 3].map((n) => (
              <Skeleton key={n} className="h-16" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <EmptyState
            icon={<CalendarClock className="size-8" aria-hidden />}
            title={all.length === 0 ? 'No schedules yet' : 'No schedules match'}
            action={
              all.length === 0 ? (
                <Link to="/schedules/new" className="no-underline">
                  <Button variant="primary">Create your first schedule</Button>
                </Link>
              ) : undefined
            }
          >
            {all.length === 0
              ? 'A schedule starts a run by itself, on a timer or when a webhook is called.'
              : 'Try another view.'}
          </EmptyState>
        ) : (
          <ul className="m-0 list-none p-0">
            {visible.map((s) => (
              <ScheduleRow
                key={s.id}
                schedule={s}
                pack={packName.get(s.pack.id) ?? s.pack.id}
                project={s.projectId ? projectName.get(s.projectId) : undefined}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const HEADERS: { name: string; text: string }[] = [
  {
    name: 'x-krama-timestamp',
    text: 'When the sender signed, in unix seconds. It must be within 5 minutes of the server’s clock.',
  },
  {
    name: 'x-krama-signature',
    text: 'sha256= followed by the hex HMAC-SHA256 of the timestamp, a dot and the raw body, keyed with the secret.',
  },
  {
    name: 'x-krama-delivery',
    text: 'Optional. An id you choose for this delivery; sending the same id again starts nothing.',
  },
  {
    name: 'x-hub-signature-256',
    text: 'GitHub-style instead of the two above: sha256= and the HMAC of the body alone. It needs x-github-delivery or x-krama-delivery.',
  },
];

function WebhookCard({ trigger }: { trigger: Extract<Schedule['trigger'], { type: 'webhook' }> }) {
  return (
    <Card className="p-4">
      <h2 className="m-0 mb-2 font-serif text-xl font-normal">Webhook</h2>
      <dl className="m-0 grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
        <Fact label="Send a POST to">
          <code className="font-mono text-xs [overflow-wrap:anywhere]">{trigger.url}</code>
        </Fact>
        <Fact label="Signed with the secret named">
          <code className="font-mono text-xs">{trigger.secretRef}</code>
        </Fact>
      </dl>
      <p className="mt-2 mb-3 text-xs text-ink3">
        The secret’s value is never shown here. Each request must prove the sender holds it, with
        these headers:
      </p>
      <dl className="m-0 flex flex-col gap-2">
        {HEADERS.map((h) => (
          <div key={h.name} className="flex flex-col gap-0.5">
            <dt className="font-mono text-xs">{h.name}</dt>
            <dd className="m-0 text-sm text-ink2">{h.text}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function History({ id }: { id: string }) {
  const runs = useScheduleRuns(id);
  const items = runs.data?.items ?? [];
  return (
    <Card className="overflow-hidden">
      <h2 className="m-0 px-4 pt-4 pb-2 font-serif text-xl font-normal">Runs</h2>
      {runs.isLoading ? (
        <div className="p-4">
          <Skeleton className="h-10" />
        </div>
      ) : runs.isError ? (
        <p role="alert" className="m-0 px-4 pb-4 text-sm text-bad">
          Could not load the runs: {runs.error.message}
        </p>
      ) : items.length === 0 ? (
        <p className="m-0 px-4 pb-4 text-sm text-ink3">This schedule has not started a run yet.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {items.map((r) => (
            <li key={r.id} className="border-t border-line">
              <Link
                to="/runs/$runId"
                params={{ runId: r.id }}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 no-underline hover:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate font-medium text-ink">{r.title}</span>
                <RunStatusBadge status={r.status} />
                <span className="text-xs text-ink3">{relativeTime(r.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {runs.data?.nextCursor && (
        <p className="m-0 border-t border-line px-4 py-2 text-xs text-ink3">
          Showing the latest {pluralise(items.length, 'run')}.
        </p>
      )}
    </Card>
  );
}

export function ScheduleDetailPage() {
  const { scheduleId } = useParams({ from: '/schedules/$scheduleId' });
  const navigate = useNavigate();
  const query = useSchedule(scheduleId);
  const packs = usePacks();
  const projects = useProjects();
  const me = useMe();

  if (query.isError) return <LoadError error={query.error} retry={() => void query.refetch()} />;
  if (!query.data)
    return (
      <div className="flex flex-col gap-4 p-7">
        <Skeleton className="h-10 w-72" />
        <Skeleton className="h-40" />
      </div>
    );
  const s = query.data as Schedule;
  const pack = packs.data?.items.find((p) => p.id === s.pack.id);
  const project = projects.data?.items.find((p) => p.id === s.projectId);
  const { text, ...otherInput } = s.input;
  const extra = Object.keys(otherInput).length > 0;
  const period = s.budget.perPeriod;

  return (
    <div className="flex min-h-full flex-col">
      <div className="px-4 pt-5 md:px-7">
        <Link
          to="/schedules"
          className="inline-flex items-center gap-1.5 text-sm text-ink2 no-underline hover:text-ink"
        >
          <ArrowLeft className="size-4" aria-hidden /> Schedules
        </Link>
      </div>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3 px-4 pt-2 pb-4 md:px-7">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 font-serif text-[30px] leading-tight font-normal">{s.name}</h1>
            <ScheduleStatusBadge status={s.status} />
          </div>
          {s.description && <p className="mt-1 mb-0 text-ink2">{s.description}</p>}
          <dl className="m-0 mt-3 grid max-w-3xl grid-cols-2 gap-x-6 gap-y-2.5 sm:grid-cols-4">
            <Fact label="Pack">
              {pack ? (
                <Link to="/packs/$packId" params={{ packId: pack.id }}>
                  {pack.name}
                </Link>
              ) : (
                s.pack.id
              )}
              {s.pack.pin === 'sha' ? ' (pinned)' : ''}
            </Fact>
            <Fact label="Project">{project?.name ?? '—'}</Fact>
            <Fact label="When">{describeTrigger(s.trigger)}</Fact>
            <Fact label="Created by">{s.owner?.name ?? s.owner?.id ?? '—'}</Fact>
            <Fact label="Next run">
              {s.nextFireAt ? `${relativeTime(s.nextFireAt)} (${formatWhen(s.nextFireAt)})` : '—'}
            </Fact>
            <Fact label="Last run">
              {s.lastRun ? (
                <Link to="/runs/$runId" params={{ runId: s.lastRun.runId }}>
                  {RUN_STATUS[s.lastRun.status].label}, {relativeTime(s.lastRun.at)}
                </Link>
              ) : (
                'Not run yet'
              )}
            </Fact>
            <Fact label="Created">{s.createdAt ? relativeTime(s.createdAt) : '—'}</Fact>
          </dl>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto">
          <ScheduleActions schedule={s} onDeleted={() => void navigate({ to: '/schedules' })} />
        </div>
      </div>

      {s.status === 'proposed' && (
        <div className="mx-4 mb-4 rounded-card border border-warn/35 bg-warn/10 p-3.5 md:mx-7">
          <ProposedNote />
        </div>
      )}

      {s.waiting && (
        <div className="mx-4 mb-4 rounded-card border border-info/35 bg-info/10 p-3.5 md:mx-7">
          <WaitingNote schedule={s} />
        </div>
      )}

      <div className="grid gap-5 px-4 pb-8 md:px-7 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card className="p-4">
            <h2 className="m-0 mb-2 font-serif text-xl font-normal">What the team does</h2>
            {typeof text === 'string' && text ? (
              <p className="m-0 text-[15px] leading-relaxed whitespace-pre-wrap">{text}</p>
            ) : (
              <p className="m-0 text-sm text-ink3">No instructions were written.</p>
            )}
            {extra && (
              <pre className="mt-3 mb-0 overflow-x-auto rounded-lg bg-panel p-3 font-mono text-xs">
                {JSON.stringify(otherInput, null, 2)}
              </pre>
            )}
          </Card>
          {s.trigger.type === 'webhook' && <WebhookCard trigger={s.trigger} />}
          <History id={s.id} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <Card className="p-4">
            <h2 className="m-0 mb-2 font-serif text-xl font-normal">Policies</h2>
            <dl className="m-0 flex flex-col gap-2.5">
              <Fact label="If the last run is still going">
                {OVERLAP_LABEL[s.policies.overlap]}
              </Fact>
              <Fact label="Fires missed while the server was down">
                {MISSED_LABEL[s.policies.missedFire]}
              </Fact>
              <Fact label="Runs at the same time">{s.policies.maxConcurrent}</Fact>
              <Fact label="Run on">{describeTarget(s.target)}</Fact>
              {s.target?.type === 'runner' && (
                <Fact label="If that computer is away">{describeOffline(s.offline)}</Fact>
              )}
              {isAdmin(me.data) && s.target && (
                <details className="text-sm text-ink2">
                  <summary className="cursor-pointer text-ink3">Details for administrators</summary>
                  <dl className="m-0 mt-1.5 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                    {offlineDetails(s).flatMap(([k, v]) => [
                      <dt key={`${k}-k`} className="text-ink3">
                        {k}
                      </dt>,
                      <dd key={`${k}-v`} className="m-0 break-all">
                        {v}
                      </dd>,
                    ])}
                  </dl>
                </details>
              )}
              {s.policies.decisionTimeout && (
                <Fact label="Unanswered decisions">
                  {s.policies.decisionTimeout.action === 'expire' ? 'Expire' : 'Escalate'} after{' '}
                  {s.policies.decisionTimeout.after}
                </Fact>
              )}
            </dl>
          </Card>
          <Card className="p-4">
            <h2 className="m-0 mb-2 font-serif text-xl font-normal">Budget</h2>
            <dl className="m-0 flex flex-col gap-2.5">
              <Fact label="Per run">{formatMoney(s.budget.perRun)}</Fact>
              {period && (
                <Fact label="Per period">
                  {formatMoney(period.amount)} per {period.period}
                </Fact>
              )}
            </dl>
          </Card>
        </div>
      </div>
    </div>
  );
}
