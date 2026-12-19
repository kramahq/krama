import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Decision, Phase, Run } from '@kramahq/contract';
import {
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDot,
  Clock,
  Loader2,
  MinusCircle,
  Pause,
  PauseCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '@kramahq/sdk';
import {
  useAllowedBackends,
  usePack,
  useProjects,
  useRun,
  useRunAction,
  useRunDecisionHistory,
  useRunDecisions,
} from '@/api/queries';
import { ActivityFeed } from '@/components/activity-feed';
import { AttachedFiles } from '@/components/run-attachments';
import { RunArtifacts } from '@/components/run-artifacts';
import { RunChanges } from '@/components/run-changes';
import { RunApprovals } from '@/components/run-approvals';
import { RunCost } from '@/components/run-cost';
import { RunDeliverables } from '@/components/run-deliverables';
import { RunConversation } from '@/components/run-follow-up';
import { RunProgress } from '@/components/run-progress';
import { RunWorkspace } from '@/components/run-workspace';
import { LiveView } from '@/components/live/live-view';
import { RunStatusBadge } from '@/components/run-bits';
import { TeamPanel } from '@/components/team-panel';
import { Markdown } from '@/components/markdown';
import { RichText } from '@/components/text';
import { useNow } from '@/components/live/use-now';
import { ConfirmDialog } from '@/components/ui/overlay';
import {
  BackLink,
  Badge,
  Button,
  Card,
  Disclosure,
  Fact,
  Field,
  Gauge,
  Notice,
  Page,
  RoleChip,
  Segmented,
  Skeleton,
  Tabs,
} from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { formatSpend, percentUsed, relativeTime } from '@/lib/format';
import { formatElapsed, phaseTiming, runSpan, waitingWorthSaying } from '@/lib/run-timing';
import { useRunView, type RunView } from '@/lib/run-view';
import { runnerDetails, runnerNotice, unattendedNote } from '@/lib/runner-status';
import { RunPlacement } from '@/components/run-placement';
import { RunSandboxInfo } from '@/components/run-sandbox';
import { hibernationDetails, hibernationNotice } from '@/lib/hibernation';
import { RUN_STATUS } from '@/lib/status';
import { LoadError } from './errors';

export type RunTab = 'overview' | 'activity' | 'changes' | 'artifacts' | 'workspace' | 'cost';
/** A reason from the platform or an agent, ended properly so it reads in a sentence. */
const sentence = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

const VIEWS = [
  { value: 'live', label: 'Live' },
  { value: 'details', label: 'Details' },
] as const;

const TABS: { value: RunTab; label: string }[] = [
  { value: 'overview', label: 'Overview' },
  { value: 'activity', label: 'Activity' },
  { value: 'changes', label: 'Changes' },
  { value: 'artifacts', label: 'Artifacts' },
  { value: 'workspace', label: 'Workspace' },
  { value: 'cost', label: 'Cost' },
];

const PHASE_ICON: Record<Phase['status'], { icon: typeof Circle; cls: string; label: string }> = {
  completed: { icon: CheckCircle2, cls: 'text-ok', label: 'Done' },
  active: { icon: Loader2, cls: 'text-info animate-spin', label: 'Working' },
  looping: { icon: RefreshCw, cls: 'text-info', label: 'Another round' },
  awaiting_decision: { icon: CircleDot, cls: 'text-warn', label: 'Waiting for you' },
  failed: { icon: XCircle, cls: 'text-bad', label: 'Failed' },
  pending: { icon: Circle, cls: 'text-ink3', label: 'Not started' },
  skipped: { icon: MinusCircle, cls: 'text-ink3', label: 'Skipped' },
};

/** A value from the API as a person reads it: "needs_changes" becomes "Needs changes". */
const words = (v: string) => {
  const t = v.replace(/[_-]+/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};

function PhaseList({
  phases,
  runStatus,
  decisions,
}: {
  phases: readonly Phase[];
  runStatus: Run['status'];
  decisions: readonly Decision[];
}) {
  // A phase that was working is not working while the whole run is stopped or waiting.
  const stalled = !['running', 'planning'].includes(runStatus);
  const now = useNow(30_000, RUN_STATUS[runStatus].active);
  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {phases.map((p) => {
        const working = p.status === 'active' || p.status === 'looping';
        const s =
          working && stalled
            ? {
                icon: PauseCircle,
                cls: 'text-warn',
                label:
                  runStatus === 'interrupted'
                    ? 'Interrupted here'
                    : `Stopped here (${RUN_STATUS[runStatus].label.toLowerCase()})`,
              }
            : PHASE_ICON[p.status];
        const timing = phaseTiming(p, decisions, now);
        const waiting = timing && waitingWorthSaying(timing);
        // Spend is shown only when it was reported for this phase; a missing figure is not news on every row.
        const cost = p.status !== 'pending' && p.cost ? formatSpend(p.cost) : undefined;
        const more = p.agentRoles.length > 0 || p.outcome || waiting;
        return (
          <li
            key={p.id}
            className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-line py-3 first:border-0 first:pt-0 last:pb-0"
          >
            <s.icon className={cn('mt-0.5 size-5', s.cls)} aria-label={s.label} />
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">{p.label}</span>
              <span className="text-[13px] text-ink3">{s.label}</span>
              {p.iteration > 1 && <Badge tone="info">round {p.iteration}</Badge>}
            </div>
            <span className="measured flex flex-col items-end pt-0.5 text-right text-[13px] text-ink3">
              {timing && (
                <span title={timing.ongoing ? 'So far' : 'How long this phase took'}>
                  {formatElapsed(timing.ms)}
                </span>
              )}
              {cost && <span className="text-ink2">{cost}</span>}
            </span>
            {more && (
              <div className="col-span-2 col-start-2 flex min-w-0 flex-col gap-2">
                {waiting && (
                  <div className="flex items-center gap-1.5 text-[13px] text-ink2">
                    <Clock className="size-3.5 shrink-0 text-warn" aria-hidden />
                    <span>Of that, {formatElapsed(timing.waitingMs)} was waiting for you</span>
                  </div>
                )}
                {p.agentRoles.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {p.agentRoles.map((r) => (
                      <RoleChip key={r} role={r} />
                    ))}
                  </div>
                )}
                {p.outcome && (
                  <div className="text-sm text-ink2">
                    <span className="font-medium text-ink">{words(p.outcome.status)}</span>:{' '}
                    {p.outcome.reason}
                    {p.outcome.feedback && (
                      <div className="prose-lite mt-1 text-[13px] text-ink2">
                        Feedback: {p.outcome.feedback}
                      </div>
                    )}
                  </div>
                )}
                {p.outcome?.findings?.map((f, fi) => (
                  <div key={fi} className="flex items-start gap-2 text-sm">
                    <Badge
                      tone={
                        f.severity === 'blocker'
                          ? 'bad'
                          : f.severity === 'major'
                            ? 'warn'
                            : 'neutral'
                      }
                    >
                      {f.severity === 'info' ? 'Note' : words(f.severity)}
                    </Badge>
                    <div className="min-w-0">
                      <div className="font-medium">{f.title}</div>
                      {f.detail && <div className="text-[13px] text-ink2">{f.detail}</div>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Recorded settings. Enforcement and live agent setup must not be inferred from configuration alone. */
function Guardrails({ run }: { run: Run }) {
  const allowed = useAllowedBackends();
  const backends = (allowed.data?.items ?? [])
    .filter((b) => b.allowed)
    .map((b) => b.wrapper.replace(/^a2a-/, ''));
  const icon = <ShieldCheck className="size-3.5" aria-hidden />;
  const review =
    run.mode === 'review' &&
    'A review-mode run of a pack without its own reviews completes only after a final human approval.';
  const native =
    run.orchestrator.delegation === 'native' &&
    'Native calls may already be in progress when reported spend reaches the cap.';
  return (
    <section className="flex flex-col gap-2" aria-label="Run controls and policy">
      <h2 className="label m-0">Run controls</h2>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge>
          {icon}
          {`Budget cap $${run.budget.max.amount}, ${run.budget.onExceed === 'pause' ? 'pauses' : 'stops'} on reported spend`}
        </Badge>
        <Badge>
          {icon}
          {run.mode === 'review'
            ? 'Review: required reviews and approvals'
            : 'Autopilot: required decisions still pause'}
        </Badge>
        {backends.length > 0 && (
          <Badge>
            {icon}
            {`Backend policy: ${backends.join(', ')}`}
          </Badge>
        )}
      </div>
      {review && <p className="m-0 text-[13px] text-ink2">{review}</p>}
      {native && <p className="m-0 text-[13px] text-ink2">{native}</p>}
    </section>
  );
}

/** Label and value rows for an administrator: every field, in a quiet grid. */
function DetailRows({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1 text-[13px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-ink3">{label}</dt>
          <dd className="m-0 break-words text-ink2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What an administrator can see of the runner a run is on: every field, kept out of the way of everyone else. */
function RunnerDetails({ run }: { run: Run }) {
  const rows = runnerDetails(run);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Runner details" className="flex flex-col gap-2">
      <h2 className="label m-0">Runner</h2>
      <DetailRows rows={rows} />
      <div>
        <MachineLink runner={run.runner!} />
      </div>
    </section>
  );
}

/** What an administrator can see of a hibernated run: the snapshot, where it is, and what each agent does afterwards. */
function HibernationDetails({ run }: { run: Run }) {
  const rows = hibernationDetails(run);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Hibernation details" className="flex flex-col gap-2">
      <h2 className="label m-0">Paused to save resources</h2>
      <DetailRows rows={rows} />
    </section>
  );
}

/** Takes you to the machine this run is on (not for the server's own runner, which is not a machine). */
function MachineLink({ runner }: { runner: NonNullable<Run['runner']> }) {
  if (runner.kind === 'inprocess') return null;
  return (
    <Link
      to="/runners"
      search={{ runner: runner.id }}
      className="text-[13px] whitespace-nowrap text-ink2 underline decoration-line2 underline-offset-4 transition-colors duration-150 hover:text-ink"
    >
      See this machine
    </Link>
  );
}

const fullTime = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/**
 * How long the run took, or how long it has been going: what a person wants to know at the top of a run. When it ran,
 * and when it last changed, are in the title for whoever needs them.
 */
function RunTime({ run }: { run: Run }) {
  const active = RUN_STATUS[run.status].active;
  const now = useNow(15_000, active && !!run.startedAt);
  const span = runSpan(run, now);
  const detail = [
    run.startedAt && `Started ${fullTime(run.startedAt)}`,
    run.endedAt && `Ended ${fullTime(run.endedAt)}`,
    `Last updated ${fullTime(run.updatedAt)}`,
  ]
    .filter(Boolean)
    .join('. ');
  if (!span)
    return (
      <Fact label="Updated">
        <span title={detail}>{relativeTime(run.updatedAt)}</span>
      </Fact>
    );
  return (
    <Fact label={span.ended ? 'Took' : 'Running for'}>
      <span title={detail}>
        {formatElapsed(span.ms)}
        {span.ended && run.endedAt && (
          <span className="text-[13px] text-ink3">, ended {relativeTime(run.endedAt)}</span>
        )}
      </span>
    </Fact>
  );
}

/** A note for the lead, sent with Resume. An empty note is the plain Resume. */
function ResumeNote({
  runId,
  onDone,
  disabled,
}: {
  runId: string;
  onDone: () => void;
  disabled?: boolean;
}) {
  const resume = useRunAction('resume');
  const toast = useToast();
  const [text, setText] = useState('');
  const id = `resume-note-${runId}`;
  return (
    <form
      className="flex w-full flex-col gap-2 sm:max-w-md"
      onSubmit={(e) => {
        e.preventDefault();
        resume.mutate(
          { id: runId, context: text },
          { onSuccess: onDone, onError: (err) => toast.error('Could not resume', err.message) },
        );
      }}
    >
      <Field label="Note for the lead" htmlFor={id} optional>
        <textarea
          id={id}
          rows={3}
          maxLength={20000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="What changed, or what to do next"
          className="w-full"
        />
      </Field>
      <div>
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          busy={resume.isPending}
          disabled={disabled}
        >
          Resume
        </Button>
      </div>
    </form>
  );
}

function Actions({ run }: { run: Run }) {
  const pause = useRunAction('pause');
  const resume = useRunAction('resume');
  const stop = useRunAction('stop');
  const toast = useToast();
  const [confirmStop, setConfirmStop] = useState(false);
  const [noting, setNoting] = useState(false);
  const fail = (what: string) => (e: Error) =>
    toast.error(`Could not ${what}`, e instanceof ApiError ? e.message : e.message);
  const canPause = run.status === 'running' || run.status === 'planning';
  // An interrupted run has its own banner with Resume, so it is not offered twice.
  const canResume = ['paused', 'blocked'].includes(run.status);
  const live = RUN_STATUS[run.status].active;
  // A run paused because its runner stayed away can be resumed once the runner is back, not before.
  const runnerAway = run.runner?.pause !== undefined && run.runner.state === 'disconnected';
  if (!canPause && !canResume && !live) return null;
  return (
    <div className="flex flex-col gap-2 lg:items-end">
      <div className="flex flex-wrap items-center gap-2">
        {canPause && (
          <Button
            busy={pause.isPending}
            onClick={() => pause.mutate(run.id, { onError: fail('pause') })}
          >
            <Pause className="size-4" aria-hidden /> Pause
          </Button>
        )}
        {canResume && (
          <Button
            variant="primary"
            busy={resume.isPending}
            disabled={runnerAway}
            title={runnerAway ? 'You can resume once the runner is back online' : undefined}
            onClick={() => resume.mutate(run.id, { onError: fail('resume') })}
          >
            <Play className="size-4" aria-hidden /> Resume
          </Button>
        )}
        {canResume && !noting && (
          <Button variant="ghost" size="sm" onClick={() => setNoting(true)}>
            Resume with a note
          </Button>
        )}
        {live && (
          <Button variant="ghost" onClick={() => setConfirmStop(true)}>
            <Square className="size-3.5" aria-hidden /> Stop
          </Button>
        )}
      </div>
      {canResume && noting && (
        <ResumeNote runId={run.id} disabled={runnerAway} onDone={() => setNoting(false)} />
      )}
      {canResume && runnerAway && (
        <p className="m-0 text-[13px] text-ink2">You can resume once the runner is back online</p>
      )}
      <ConfirmDialog
        open={confirmStop}
        title="Stop this run?"
        confirmLabel="Stop run"
        cancelLabel="Keep going"
        busy={stop.isPending}
        onCancel={() => setConfirmStop(false)}
        onConfirm={() =>
          stop.mutate(run.id, {
            onError: fail('stop'),
            onSettled: () => setConfirmStop(false),
          })
        }
      >
        The agents stop where they are and the run cannot be resumed. Files already saved stay.
      </ConfirmDialog>
    </div>
  );
}

function Overview({ run }: { run: Run }) {
  const pack = usePack(run.pack.id);
  const pending = useRunDecisions(run.id);
  const history = useRunDecisionHistory(run.id);
  const ds = pending.data?.items ?? [];
  const all = history.data?.items ?? [];
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:items-start">
      <div className="flex min-w-0 flex-col gap-6">
        {ds.length > 0 && (
          <Card className="flex flex-col gap-2 border-accent/60 bg-accent/10 p-4">
            <div className="font-medium">
              {ds.length === 1
                ? 'This run is waiting for you'
                : `${ds.length} questions are waiting for you`}
            </div>
            <ul className="m-0 flex list-none flex-col p-0">
              {ds.map((d) => (
                <li key={d.id}>
                  <Link
                    to="/inbox"
                    search={{ id: d.id }}
                    className="-mx-2 flex items-center justify-between gap-3 rounded-control px-2 py-2 text-sm font-medium text-ink no-underline transition-colors duration-150 hover:bg-accent/15"
                  >
                    {d.title}
                    <ChevronRight className="size-4 shrink-0 text-ink2" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}
        <RunDeliverables runId={run.id} />
        {run.summary && (
          <Card className="flex flex-col gap-2 p-4">
            <div className="label">What the orchestrator says</div>
            {/* Headings in a summary are its sections, not the page's: they stay the size of a card title. */}
            <div className="[&_h3]:mt-4 [&_h3]:mb-1 [&_h3]:text-base [&_h4]:mt-4 [&_h4]:mb-1 [&_h4]:text-[15px] [&_h5]:text-sm [&_h6]:text-sm [&>div]:text-[15px]">
              <Markdown text={run.summary} />
            </div>
          </Card>
        )}
        <RunConversation run={run} />
        <Card className="p-4">
          <div className="label mb-1">Phases</div>
          {run.phases?.length ? (
            <>
              <PhaseList phases={run.phases} runStatus={run.status} decisions={all} />
              {!pack.data?.methodology &&
                run.phases.length === 1 &&
                run.phases[0]!.id === 'run' && (
                  <p className="m-0 mt-3 text-[13px] text-ink3">
                    No plan has been declared, so the whole run is one phase. If the orchestrator
                    plans, its phases replace this one.
                  </p>
                )}
            </>
          ) : (
            <p className="m-0 pt-2 text-sm text-ink3">
              The orchestrator has not planned any phases yet. They appear here as it declares them.
            </p>
          )}
        </Card>
      </div>
      <div className="flex min-w-0 flex-col gap-6">
        <Card className="flex flex-col gap-2 p-4">
          <div className="label">Request</div>
          <RichText text={run.input.text ?? 'No request text.'} className="text-sm" />
        </Card>
        <RunApprovals decisions={all} />
        <AttachedFiles ids={run.input.attachments} />
        <TeamPanel pack={pack.data} run={run} />
      </div>
    </div>
  );
}

/** The messages that sit between the header and the run: why it waits, what went wrong, what to do. */
function Banners({ run: r }: { run: Run }) {
  const resume = useRunAction('resume');
  const toast = useToast();
  const [noting, setNoting] = useState(false);
  const notice = runnerNotice(r);
  const byItself = unattendedNote(r);
  const asleep = hibernationNotice(r);
  const shown =
    r.status === 'queued' ||
    (byItself && !notice) ||
    notice ||
    asleep ||
    r.status === 'interrupted' ||
    (r.status === 'waiting' && r.wake) ||
    r.status === 'blocked' ||
    r.status === 'failed';
  if (!shown) return null;
  return (
    <div className="flex flex-col gap-2 pb-6">
      {r.status === 'queued' && (
        <Notice tone="info" title="This run is waiting for a free slot">
          {sentence(
            r.statusReason ??
              'Your organisation is at its limit of active runs; this one starts when one finishes',
          )}{' '}
          You do not need to do anything.
        </Notice>
      )}
      {byItself && !notice && (
        <Notice tone="info" title={byItself.title}>
          {byItself.detail}
        </Notice>
      )}
      {notice && (
        <Notice
          tone={notice.tone === 'warn' ? 'warn' : 'info'}
          title={notice.title}
          action={r.runner && <MachineLink runner={r.runner} />}
        >
          {notice.detail}
        </Notice>
      )}
      {asleep && (
        <Notice tone="info" title={asleep.title}>
          {asleep.detail}
        </Notice>
      )}
      {r.status === 'interrupted' && (
        <Notice
          tone="warn"
          title="This run was interrupted"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                busy={resume.isPending}
                onClick={() =>
                  resume.mutate(r.id, {
                    onError: (e) => toast.error('Could not resume', e.message),
                  })
                }
              >
                <Play className="size-3.5" aria-hidden /> Resume
              </Button>
              {!noting && (
                <Button variant="ghost" size="sm" onClick={() => setNoting(true)}>
                  Resume with a note
                </Button>
              )}
            </div>
          }
        >
          {sentence(r.statusReason ?? 'It stopped before it finished')} Nothing already done is
          repeated.
          {noting && (
            <div className="mt-3">
              <ResumeNote runId={r.id} onDone={() => setNoting(false)} />
            </div>
          )}
        </Notice>
      )}
      {r.status === 'waiting' && r.wake && (
        <Notice tone="info" title={`This run is sleeping and wakes ${relativeTime(r.wake.at)}`}>
          {new Date(r.wake.at).toLocaleString('en-GB', {
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
          })}
          {r.wake.note ? `, ${sentence(r.wake.note)}` : ''}
        </Notice>
      )}
      {r.status === 'blocked' && (
        <Notice tone="warn" title="This run is blocked">
          {sentence(r.statusReason ?? 'It cannot continue')} Fix the cause, then resume.
        </Notice>
      )}
      {r.status === 'failed' && (
        // Not tone="bad": that is an alert, and this is a state the page reports, not a failure of the page.
        <Notice tone="warn" title="This run failed" className="border-bad/35 bg-bad/8">
          {sentence(r.statusReason ?? 'No reason was recorded')}
        </Notice>
      )}
    </div>
  );
}

export function RunDetailPage() {
  const { runId } = useParams({ from: '/runs/$runId' });
  const { tab: tabParam, file: fileParam } = useSearch({ from: '/runs/$runId' });
  const navigate = useNavigate({ from: '/runs/$runId' });
  const run = useRun(runId);
  const pack = usePack(run.data?.pack.id);
  const projects = useProjects();
  const tab = tabParam ?? 'overview';
  const [chosen, chooseView] = useRunView();
  // A link to a tab (Artifacts from the Inbox) is a link to the detail, whatever view was chosen last.
  const view: RunView = tabParam ? 'details' : chosen;
  const back = (
    <BackLink>
      <Link to="/runs">Runs</Link>
    </BackLink>
  );

  if (run.isLoading)
    return (
      <Page width="full">
        <div className="flex flex-col gap-3 pt-6 pb-5 md:pt-8" aria-busy="true">
          {back}
          <Skeleton className="h-8 w-full max-w-md" />
          <Skeleton className="h-5 w-40" />
          <div className="mt-2 grid grid-cols-2 gap-3 sm:flex sm:gap-8">
            {[0, 1, 2, 3].map((n) => (
              <Skeleton key={n} className="h-9 sm:w-28" />
            ))}
          </div>
        </div>
        <Skeleton className="h-[22rem] rounded-card" />
      </Page>
    );
  if (run.isError)
    return (
      <Page width="full">
        <div className="pt-6 md:pt-8">{back}</div>
        <LoadError error={run.error} retry={() => void run.refetch()} />
      </Page>
    );
  const r = run.data!;
  const project = projects.data?.items.find((p) => p.id === r.projectId);
  const pct = percentUsed(r.budget.max, r.budget.spent);
  const overCap = pct !== undefined && pct > 100;
  const tabLabel = TABS.find((t) => t.value === tab)?.label ?? 'Overview';

  return (
    <Page width="full">
      <div className="flex flex-col gap-3 pt-6 pb-6 md:pt-8">
        {back}
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between lg:gap-10">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-2">
              <h1 className="m-0 text-2xl leading-8 font-medium tracking-[-0.01em]">{r.title}</h1>
              <div className="flex flex-wrap items-center gap-2">
                <RunStatusBadge status={r.status} run={r} />
                <Badge>{r.mode === 'review' ? 'Review mode' : 'Autopilot'}</Badge>
              </div>
            </div>
            {/* On a phone the four facts are one line of values; their names stay for a screen reader. */}
            <dl className="m-0 flex flex-wrap gap-x-4 gap-y-1 max-sm:text-ink2 sm:gap-x-8 sm:gap-y-3 max-sm:[&_dt]:sr-only">
              <Fact label="Pack">
                {pack.data && <>{pack.data.name} </>}
                <span className="measured text-[13px] text-ink2">{r.pack.version}</span>
              </Fact>
              <Fact label="Project">{project?.name ?? 'No project'}</Fact>
              <Fact label="Started by">{r.createdBy.name ?? r.createdBy.id}</Fact>
              <RunTime run={r} />
            </dl>
          </div>
          <div className="flex flex-col gap-4 lg:w-72 lg:shrink-0 lg:items-end">
            <Segmented
              label="View"
              value={view}
              className="w-full md:w-fit [&>button]:flex-1 [&>button]:justify-center md:[&>button]:flex-none"
              onChange={(v) => {
                chooseView(v);
                if (v === 'live' && tabParam)
                  void navigate({ search: { tab: undefined }, replace: true });
              }}
              options={VIEWS}
            />
            <div className="flex w-full flex-col gap-1.5 md:max-w-sm lg:w-56">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="measured font-medium">{formatSpend(r.budget.spent)}</span>
                <span className={cn('text-[13px]', overCap ? 'font-medium text-bad' : 'text-ink3')}>
                  of ${r.budget.max.amount} cap{pct !== undefined && ` · ${pct}%`}
                  {overCap && ' · over cap'}
                </span>
              </div>
              <Gauge percent={pct} label="Budget used" />
            </div>
            <Actions run={r} />
          </div>
        </div>
      </div>

      <Banners run={r} />

      {view === 'live' ? (
        <LiveView run={r} onShowDetails={() => chooseView('details')} />
      ) : (
        <>
          <RunProgress run={r} className="mb-6" />
          <Card className="mb-6 px-4 py-1">
            <Disclosure
              title="Controls and placement"
              summary="Budget, review rules and where the agents run"
            >
              <div className="flex flex-col gap-5 pb-4">
                <Guardrails run={r} />
                <RunPlacement run={r} />
                <RunSandboxInfo run={r} />
                <RunnerDetails run={r} />
                <HibernationDetails run={r} />
              </div>
            </Disclosure>
          </Card>

          <Tabs
            label="Run"
            value={tab}
            options={TABS}
            className="-mx-4 px-4 md:mx-0 md:px-0"
            onChange={(t) =>
              void navigate({
                search: { tab: t === 'overview' ? undefined : t },
                replace: true,
              })
            }
          />

          <div role="tabpanel" aria-label={tabLabel} className="pt-6">
            {tab === 'overview' && <Overview run={r} />}
            {tab === 'activity' && <ActivityFeed runId={r.id} />}
            {tab === 'changes' && <RunChanges runId={r.id} />}
            {tab === 'artifacts' && <RunArtifacts runId={r.id} selected={fileParam} />}
            {tab === 'workspace' && <RunWorkspace runId={r.id} />}
            {tab === 'cost' && <RunCost run={r} />}
          </div>
        </>
      )}
    </Page>
  );
}
