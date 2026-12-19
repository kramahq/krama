import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Schedule } from '@kramahq/contract';
import { Plus } from 'lucide-react';
import { useMemo, useState, type CSSProperties } from 'react';
import {
  useMe,
  usePacks,
  useProjects,
  useSchedule,
  useScheduleRuns,
  useSchedules,
} from '@/api/queries';
import { EmptyFigure } from '@/components/figures';
import { RunStatusBadge } from '@/components/run-bits';
import {
  ProposedNote,
  ScheduleActions,
  ScheduleStatusBadge,
  StartedNote,
  WaitingNote,
} from '@/components/schedule-bits';
import {
  BackLink,
  Button,
  Card,
  Disclosure,
  EmptyState,
  Fact,
  Notice,
  Page,
  PageHeader,
  Section,
  Segmented,
  Skeleton,
  buttonStyle,
} from '@/components/ui/primitives';
import { formatMoney, pluralise, relativeTime } from '@/lib/format';
import { useHidden } from '@/lib/pending-removals';
import { canOperate, isAdmin } from '@/lib/roles';
import {
  cronInWords,
  describeOffline,
  describeTarget,
  describeTrigger,
  durationInWords,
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

/** A next fire time already past means it is due and the server has not got to it yet, not that it ran. */
function nextWhen(iso: string): string {
  return Date.parse(iso) <= Date.now() ? 'Due now' : relativeTime(iso);
}

/** When it runs next, in words. A schedule that is not active has no next time. */
function nextText(s: Schedule): string {
  if (s.status === 'proposed') return 'Will not run until it is confirmed';
  if (s.nextFireAt) {
    const when = nextWhen(s.nextFireAt);
    return when === 'Due now' ? 'Next run is due now' : `Next run ${when}`;
  }
  if (s.trigger.type === 'webhook') return 'Runs when its webhook is called';
  if (s.trigger.type === 'event') return 'Runs when a matching event arrives';
  return 'No run is scheduled';
}

/** A cron schedule in words, when the words are sure; the other kinds already read as words. */
const cronWords = (t: Schedule['trigger']): string | undefined =>
  t.type === 'cron' ? cronInWords(t.expression) : undefined;

/**
 * When a schedule runs: the words first, then the trigger exactly as stored. A cron string is what the system wrote,
 * so it is set in the measured face; an interval or a webhook is already words and appears once.
 */
function When({ trigger }: { trigger: Schedule['trigger'] }) {
  const words = cronWords(trigger);
  const raw = describeTrigger(trigger);
  return (
    <>
      {words && <span>{words}</span>}
      <span className={trigger.type === 'cron' ? 'measured text-ink3' : undefined}>{raw}</span>
    </>
  );
}

function LastRun({ schedule: s }: { schedule: Schedule }) {
  if (!s.lastRun) return <span>Not run yet</span>;
  return (
    <span>
      Last run{' '}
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
  operator,
  index,
}: {
  schedule: Schedule;
  pack: string;
  project: string | undefined;
  operator: boolean;
  index: number;
}) {
  // The run "Run now" started, so the row can lead to it.
  const [started, setStarted] = useState<string | undefined>(undefined);
  return (
    <li className="flex flex-col gap-2 p-4" style={{ '--i': index } as CSSProperties}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link
          to="/schedules/$scheduleId"
          params={{ scheduleId: s.id }}
          className="min-w-0 truncate font-medium text-ink no-underline hover:underline"
        >
          {s.name}
        </Link>
        <ScheduleStatusBadge status={s.status} />
        {operator && (
          <div className="-ml-3 basis-full md:-mr-3 md:ml-auto md:basis-auto">
            <ScheduleActions schedule={s} onStarted={setStarted} />
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink2 [overflow-wrap:anywhere]">
        <When trigger={s.trigger} />
        <span>
          {pack}
          {project && ` · ${project}`}
        </span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink3">
        <span>{nextText(s)}</span>
        <LastRun schedule={s} />
        {started && <StartedNote runId={started} />}
      </div>
      {s.status === 'proposed' && <ProposedNote />}
      <WaitingNote schedule={s} />
    </li>
  );
}

export function SchedulesPage() {
  const { view: viewParam } = useSearch({ from: '/schedules' });
  const navigate = useNavigate({ from: '/schedules' });
  const schedules = useSchedules();
  const packs = usePacks();
  const projects = useProjects();
  const me = useMe();
  const operator = canOperate(me.data?.roles);

  const view = VIEWS.find((v) => v === viewParam) ?? 'all';
  const packName = useMemo(
    () => new Map((packs.data?.items ?? []).map((p) => [p.id, p.name])),
    [packs.data],
  );
  const projectName = useMemo(
    () => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])),
    [projects.data],
  );

  const gone = useHidden('schedule');
  const all = ((schedules.data?.items ?? []) as Schedule[]).filter((s) => !gone(s.id));
  const visible = all.filter((s) => inView(s, view));
  const count = (v: View) => all.filter((s) => inView(s, v)).length;
  const waiting = count('proposed');
  const setView = (v: View) =>
    void navigate({ search: (p) => ({ ...p, view: v === 'all' ? undefined : v }) });

  const header = (
    <PageHeader
      title="Schedules"
      sub={
        schedules.isLoading
          ? 'Loading…'
          : schedules.isError
            ? undefined
            : `${count('active')} active${waiting ? `, ${waiting} waiting for you` : ''}`
      }
    >
      {operator && (
        <Link to="/schedules/new" className={buttonStyle({ variant: 'primary' })}>
          <Plus className="size-4" aria-hidden /> New schedule
        </Link>
      )}
    </PageHeader>
  );

  if (schedules.isError)
    return (
      <Page>
        {header}
        <LoadError error={schedules.error} retry={() => void schedules.refetch()} />
      </Page>
    );

  return (
    <Page>
      {header}
      {!operator && me.data && (
        <p className="m-0 -mt-2 mb-4 text-[13px] text-ink3">
          An operator can create and change schedules
        </p>
      )}

      {all.length > 0 && (
        <div className="mb-4 flex min-w-0">
          <Segmented<View>
            label="Show"
            value={view}
            onChange={setView}
            options={[
              { value: 'all', label: 'All', count: count('all') },
              { value: 'active', label: 'Active', count: count('active') },
              { value: 'paused', label: 'Paused', count: count('paused') },
              { value: 'proposed', label: 'Proposed', count: count('proposed') },
              { value: 'problem', label: 'Needs attention', count: count('problem') },
            ]}
          />
        </div>
      )}

      {schedules.isLoading ? (
        <div className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((n) => (
            <Skeleton key={n} className="h-20" />
          ))}
        </div>
      ) : all.length === 0 ? (
        <Card>
          <EmptyState
            art={<EmptyFigure name="schedules" />}
            title="No schedules yet"
            action={
              operator ? (
                <Button variant="primary" onClick={() => void navigate({ to: '/schedules/new' })}>
                  Create your first schedule
                </Button>
              ) : undefined
            }
          >
            A schedule starts a run by itself, on a timer or when a webhook is called
          </EmptyState>
        </Card>
      ) : visible.length === 0 ? (
        <Card>
          <EmptyState
            title="No schedules match"
            action={<Button onClick={() => setView('all')}>Show all</Button>}
          >
            None of your schedules are in this view
          </EmptyState>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="stagger m-0 list-none divide-y divide-line p-0">
            {visible.map((s, i) => (
              <ScheduleRow
                key={s.id}
                schedule={s}
                pack={packName.get(s.pack.id) ?? s.pack.id}
                project={s.projectId ? projectName.get(s.projectId) : undefined}
                operator={operator}
                index={i}
              />
            ))}
          </ul>
        </Card>
      )}
    </Page>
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
    <Section title="Webhook" sub="Another system starts a run by calling this address">
      <Card className="flex flex-col gap-4 p-4">
        <dl className="m-0 grid gap-x-6 gap-y-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="label">Send a POST to</dt>
            <dd className="m-0">
              <code className="measured text-[13px] break-all">{trigger.url}</code>
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="label">Signed with the secret named</dt>
            <dd className="m-0">
              <code className="measured text-[13px] break-all">{trigger.secretRef}</code>
            </dd>
          </div>
        </dl>
        <p className="m-0 text-[13px] text-ink2">
          The secret’s value is never shown here. Each request must prove the sender holds it, with
          these headers:
        </p>
        <dl className="m-0 flex flex-col divide-y divide-line border-t border-line">
          {HEADERS.map((h) => (
            <div key={h.name} className="flex flex-col gap-0.5 py-2.5 last:pb-0">
              <dt className="measured text-[13px] text-ink">{h.name}</dt>
              <dd className="m-0 text-[13px] text-ink2">{h.text}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </Section>
  );
}

function History({ id }: { id: string }) {
  const runs = useScheduleRuns(id);
  const items = runs.data?.items ?? [];
  return (
    <Section title="Runs" sub="The runs this schedule started, newest first">
      {runs.isLoading ? (
        <Card className="flex flex-col gap-3 p-4">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </Card>
      ) : runs.isError ? (
        <Notice
          tone="bad"
          title="The runs did not load"
          action={
            <Button size="sm" onClick={() => void runs.refetch()}>
              Try again
            </Button>
          }
        >
          {runs.error.message}
        </Notice>
      ) : items.length === 0 ? (
        <Card className="p-4">
          <p className="m-0 text-ink3">This schedule has not started a run yet.</p>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="m-0 list-none divide-y divide-line p-0">
            {items.map((r) => (
              <li key={r.id}>
                <Link
                  to="/runs/$runId"
                  params={{ runId: r.id }}
                  className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-inherit no-underline transition-colors duration-150 hover:bg-hover"
                >
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{r.title}</span>
                  <RunStatusBadge status={r.status} />
                  <span className="text-[13px] text-ink3">{relativeTime(r.createdAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
          {runs.data?.nextCursor && (
            <p className="m-0 border-t border-line px-4 py-2.5 text-[13px] text-ink3">
              Showing the latest {pluralise(items.length, 'run')}
            </p>
          )}
        </Card>
      )}
    </Section>
  );
}

const back = (
  <BackLink>
    <Link to="/schedules">Schedules</Link>
  </BackLink>
);

export function ScheduleDetailPage() {
  const { scheduleId } = useParams({ from: '/schedules/$scheduleId' });
  const navigate = useNavigate();
  const query = useSchedule(scheduleId);
  const packs = usePacks();
  const projects = useProjects();
  const me = useMe();

  if (query.isError)
    return (
      <Page>
        <div className="pt-6 md:pt-8">{back}</div>
        <LoadError error={query.error} retry={() => void query.refetch()} />
      </Page>
    );
  if (!query.data)
    return (
      <Page>
        <div className="flex flex-col gap-3 pt-6 pb-5 md:pt-8">
          {back}
          <Skeleton className="h-8 w-72 max-w-full" />
          <Skeleton className="h-5 w-96 max-w-full" />
        </div>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
        </div>
      </Page>
    );
  const s = query.data as Schedule;
  const pack = packs.data?.items.find((p) => p.id === s.pack.id);
  const project = projects.data?.items.find((p) => p.id === s.projectId);
  const { text, ...otherInput } = s.input;
  const extra = Object.keys(otherInput).length > 0;
  const period = s.budget.perPeriod;

  return (
    <Page>
      <PageHeader title={s.name} sub={s.description} back={back}>
        <ScheduleStatusBadge status={s.status} />
        <ScheduleActions schedule={s} edit onDeleted={() => void navigate({ to: '/schedules' })} />
      </PageHeader>

      {(s.status === 'proposed' || s.waiting) && (
        <div className="mb-6 flex flex-col gap-3">
          {s.status === 'proposed' && <ProposedNote />}
          <WaitingNote schedule={s} />
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-8">
          <Card className="p-4">
            <dl className="m-0 grid gap-x-6 gap-y-4 sm:grid-cols-2">
              <Fact label="When">
                <span className="flex flex-col">
                  <When trigger={s.trigger} />
                </span>
              </Fact>
              <Fact label="Next run">
                {s.nextFireAt ? (
                  <span className="flex flex-col">
                    <span>{nextWhen(s.nextFireAt)}</span>
                    <span className="measured text-[13px] text-ink3">
                      {formatWhen(s.nextFireAt)}
                    </span>
                  </span>
                ) : (
                  <span className="text-ink3">{nextText(s)}</span>
                )}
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
              <Fact label="Pack">
                {pack ? (
                  <Link to="/packs/$packId" params={{ packId: pack.id }}>
                    {pack.name}
                  </Link>
                ) : (
                  s.pack.id
                )}
                {s.pack.pin === 'sha' ? ', pinned' : ''}
              </Fact>
              <Fact label="Project">{project?.name ?? 'None'}</Fact>
              {s.owner && <Fact label="Created by">{s.owner.name ?? s.owner.id}</Fact>}
              {s.createdAt && <Fact label="Created">{relativeTime(s.createdAt)}</Fact>}
            </dl>
          </Card>

          <Section title="What the team does">
            <Card className="flex flex-col gap-3 p-4">
              {typeof text === 'string' && text ? (
                <p className="m-0 leading-relaxed whitespace-pre-wrap">{text}</p>
              ) : (
                <p className="m-0 text-ink3">No instructions were written</p>
              )}
              {extra && (
                <pre className="measured m-0 overflow-x-auto rounded-control bg-panel p-3 text-xs">
                  {JSON.stringify(otherInput, null, 2)}
                </pre>
              )}
            </Card>
          </Section>

          {s.trigger.type === 'webhook' && <WebhookCard trigger={s.trigger} />}
          <History id={s.id} />
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <Card className="flex flex-col gap-4 p-4">
            <h2 className="m-0 text-base font-medium">Policies</h2>
            <dl className="m-0 flex flex-col gap-4">
              <Fact label="If the last run is still going">
                {OVERLAP_LABEL[s.policies.overlap]}
              </Fact>
              <Fact label="Fires missed while the server was down">
                {MISSED_LABEL[s.policies.missedFire]}
              </Fact>
              <Fact label="Runs at the same time">
                <span className="measured">{s.policies.maxConcurrent}</span>
              </Fact>
              <Fact label="Run on">{describeTarget(s.target)}</Fact>
              {s.target?.type === 'runner' && (
                <Fact label="If that computer is away">{describeOffline(s.offline)}</Fact>
              )}
              {s.policies.decisionTimeout && (
                <Fact label="Unanswered decisions">
                  {s.policies.decisionTimeout.action === 'expire' ? 'Expire' : 'Escalate'} after{' '}
                  {durationInWords(s.policies.decisionTimeout.after)}
                </Fact>
              )}
            </dl>
            {isAdmin(me.data?.roles) && s.target && (
              <div className="border-t border-line pt-2">
                <Disclosure title="Details for administrators">
                  <dl className="m-0 flex flex-col gap-3">
                    {offlineDetails(s).map(([k, v]) => (
                      <div key={k} className="flex min-w-0 flex-col gap-0.5">
                        <dt className="label">{k}</dt>
                        <dd className="measured m-0 text-[13px] break-all">{v}</dd>
                      </div>
                    ))}
                  </dl>
                </Disclosure>
              </div>
            )}
          </Card>
          <Card className="flex flex-col gap-4 p-4">
            <h2 className="m-0 text-base font-medium">Budget</h2>
            <dl className="m-0 flex flex-col gap-4">
              <Fact label="Per run">
                <span className="measured">{formatMoney(s.budget.perRun)}</span>
              </Fact>
              {period && (
                <Fact label="Per period">
                  <span className="measured">{formatMoney(period.amount)}</span> per {period.period}
                </Fact>
              )}
            </dl>
          </Card>
        </div>
      </div>
    </Page>
  );
}
