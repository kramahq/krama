import { Checkbox } from '@/components/ui/primitives';
import type { StudioCheckItem, StudioIssue, StudioOutline } from '@kramahq/contract';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight, CircleAlert, CircleCheck, CircleMinus, CircleX } from 'lucide-react';
import { useId, useState } from 'react';
import { useCheckStudioPack, useStudioCheckResult, useStudioTrials } from '@/api/studio';
import {
  Badge,
  Button,
  Card,
  Disclosure,
  Notice,
  Section,
  Skeleton,
  LinkButton,
} from '@/components/ui/primitives';
import { DiscStack } from '@/components/agent-disc';
import { agentName } from '@/lib/agent-name';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { RUN_STATUS } from '@/lib/status';
import { checkSummary, roleOf } from '@/lib/studio';
import { IssueList } from './issue-list';
import type { StudioTabProps } from './types';

const CHECK_STATUS: Record<
  StudioCheckItem['status'],
  { word: string; icon: typeof CircleCheck; className: string }
> = {
  ok: { word: 'Ready', icon: CircleCheck, className: 'text-ok' },
  missing: { word: 'Missing', icon: CircleAlert, className: 'text-warn' },
  failed: { word: 'Failed', icon: CircleX, className: 'text-bad' },
  skipped: { word: 'Not checked', icon: CircleMinus, className: 'text-ink3' },
};

/** A fix that is a command to type is shown as one. */
const COMMAND = /^(npm|npx|pnpm|yarn|brew|pip|pipx|apt|apt-get|winget|git|krama|curl|docker) /;

/** The runs that tried this pack, newest first. Shared by the Check tab and the Try page. */
export function TrialList({ name }: { name: string }) {
  const trials = useStudioTrials(name);
  if (trials.isPending)
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-14 rounded-card" />
        <Skeleton className="h-14 rounded-card" />
      </div>
    );
  if (trials.isError)
    return (
      <Notice
        tone="bad"
        title="The trials could not be read"
        action={
          <Button size="sm" className="pointer-coarse:h-11" onClick={() => void trials.refetch()}>
            Try again
          </Button>
        }
      >
        {trials.error.message}
      </Notice>
    );
  if (trials.data.length === 0)
    return <p className="m-0 text-sm text-ink3">Nothing has been tried yet</p>;
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {trials.data.map((t) => {
          const status = RUN_STATUS[t.status as keyof typeof RUN_STATUS] ?? {
            label: t.status,
            tone: 'neutral' as const,
            active: false,
          };
          return (
            <li key={t.runId}>
              <Link
                to="/runs/$runId"
                params={{ runId: t.runId }}
                className="flex min-h-11 items-start gap-3 px-3 py-3 text-ink no-underline transition-colors duration-150 hover:bg-hover md:px-4"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-sm break-words">{t.title || 'Trial run'}</span>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink3">
                    <Badge tone={status.tone} dot={status.active}>
                      {status.label}
                    </Badge>
                    {t.current && <Badge tone="info">This draft</Badge>}
                    <span>
                      {t.of}, {relativeTime(t.startedAt)}
                    </span>
                  </span>
                </div>
                <ChevronRight className="mt-0.5 size-4 shrink-0 text-ink3" aria-hidden />
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** The same finding for several agents is one row that names them: the list says each thing once. */
export function groupChecks(
  items: readonly StudioCheckItem[],
): { item: StudioCheckItem; agents: string[] }[] {
  const rows = new Map<string, { item: StudioCheckItem; agents: string[] }>();
  for (const item of items) {
    const key = JSON.stringify([item.kind, item.status, item.subject, item.message, item.fix]);
    const row = rows.get(key) ?? { item, agents: [] };
    if (item.agent) row.agents.push(item.agent);
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** The result of "Will it run here", in the order the server found it. */
function CheckItems({ items, outline }: { items: StudioCheckItem[]; outline: StudioOutline }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {groupChecks(items).map(({ item, agents }, i) => {
          const names = agents.map((a) => agentName(roleOf(outline, a)));
          const s = CHECK_STATUS[item.status];
          return (
            <li
              key={`${item.kind}-${item.subject}-${i}`}
              className="flex items-start gap-3 p-3 md:p-4"
            >
              <s.icon className={cn('mt-0.5 size-4 shrink-0', s.className)} aria-hidden />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className={cn('text-[13px] font-medium', s.className)}>{s.word}</span>
                  <span className="measured min-w-0 text-xs break-all text-ink3">
                    {names.length === 1 ? `${names[0]}, ${item.subject}` : item.subject}
                  </span>
                </span>
                <span className="text-sm break-words">{item.message}</span>
                {item.fix && (
                  <span className="text-[13px] break-words text-ink2">
                    {COMMAND.test(item.fix) ? (
                      <code className="measured">{item.fix}</code>
                    ) : (
                      item.fix
                    )}
                  </span>
                )}
                {names.length > 1 && (
                  <Disclosure quiet title={`${names.length} agents`}>
                    <p className="m-0 text-[13px] break-words text-ink2">{names.join(', ')}</p>
                  </Disclosure>
                )}
              </div>
              {names.length > 1 && <DiscStack names={names} className="max-md:hidden" />}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function WillItRun({ name, document }: StudioTabProps) {
  const id = useId();
  const check = useCheckStudioPack(name);
  const result = useStudioCheckResult(name);
  const [start, setStart] = useState(false);
  const data = result.data;
  return (
    <Section
      title="Will it run here"
      action={
        <Button
          size="sm"
          className="pointer-coarse:h-11"
          busy={check.isPending}
          onClick={() => check.mutate({ start })}
        >
          {check.isPending ? 'Checking' : 'Check'}
        </Button>
      }
    >
      <label
        htmlFor={`${id}-start`}
        className="flex min-h-8 cursor-pointer items-center gap-3 self-start text-[13px] text-ink2 pointer-coarse:min-h-11"
      >
        <Checkbox id={`${id}-start`} checked={start} onChange={(e) => setStart(e.target.checked)} />
        Also start each agent once (slower; it starts real processes)
      </label>
      {check.isError ? (
        <Notice
          tone="bad"
          title="The check did not finish"
          action={
            <Button
              size="sm"
              className="pointer-coarse:h-11"
              onClick={() => check.mutate({ start })}
            >
              Try again
            </Button>
          }
        >
          {check.error.message}
        </Notice>
      ) : check.isPending && !data ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <Skeleton className="h-16 rounded-card" />
          <Skeleton className="h-16 rounded-card" />
        </div>
      ) : data ? (
        <div className={cn('flex flex-col gap-3', check.isPending && 'opacity-60')}>
          <p className="m-0 flex items-center gap-2 text-sm font-medium">
            {data.ready ? (
              <CircleCheck className="size-4 text-ok" aria-hidden />
            ) : (
              <CircleAlert className="size-4 text-warn" aria-hidden />
            )}
            {checkSummary(data.items)}
            {data.started && (
              <span className="font-normal text-ink3">Each agent was started once.</span>
            )}
          </p>
          <CheckItems items={data.items} outline={document.outline} />
        </div>
      ) : (
        <p className="m-0 text-sm text-ink3">Not checked yet</p>
      )}
    </Section>
  );
}

/**
 * The Check tab (UI-SPEC 5.4): what needs fixing (`IssueList`), whether it will run here, and the trials.
 */
export function CheckTab(props: StudioTabProps) {
  const { name, document } = props;
  const navigate = useNavigate();

  const open = (issue: StudioIssue) => {
    const t = issue.target;
    if (t?.part === 'file')
      return void navigate({
        to: '/studio/p/$name/file',
        params: { name },
        search: document.files.some((f) => f.path === issue.path) ? { path: issue.path } : {},
      });
    if (t?.agent && document.outline.agents.some((a) => a.id === t.agent))
      return void navigate({
        to: '/studio/p/$name/agent/$agentId',
        params: { name, agentId: t.agent },
        hash: t.part === 'team' || t.part === 'pack' ? 'team' : t.part,
      });
    if (t?.part === 'inputs')
      return void navigate({ to: '/studio/p/$name', params: { name }, search: { tab: 'work' } });
    if (t?.part === 'pack' && issue.code.startsWith('invalid'))
      return void navigate({ to: '/studio/p/$name/file', params: { name } });
    return void navigate({ to: '/studio/p/$name', params: { name }, search: {} });
  };

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <Section title="What needs fixing">
        <IssueList issues={document.issues} outline={document.outline} onOpen={open} />
      </Section>
      <WillItRun {...props} />
      <Section
        title="Trials"
        action={
          <LinkButton variant="secondary" size="sm" className="pointer-coarse:h-11">
            <Link to="/studio/p/$name/try" params={{ name }}>
              Try it
            </Link>
          </LinkButton>
        }
      >
        <TrialList name={name} />
      </Section>
    </div>
  );
}
