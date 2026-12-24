import type { ActivityItem } from '@kramahq/sdk';
import {
  Brain,
  ChevronRight,
  CircleDashed,
  CircleDot,
  FilePen,
  FileText,
  MessageSquare,
  MessagesSquare,
  Package,
  Radio,
  ScrollText,
  Settings2,
  SquareTerminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Select } from '@/components/ui/select';
import { useActivity } from '@/api/live';
import { useRun } from '@/api/queries';
import {
  buildEntries,
  entryShown,
  rawForDisplay,
  type Detail,
  type Entry,
  type EntryIcon,
} from '@/lib/activity';
import { cn } from '@/lib/cn';
import { clockTime, duration } from '@/lib/format';
import { RUN_STATUS } from '@/lib/status';
import { RoleChip, Button, Chip, Disclosure, EmptyState, Notice, Skeleton } from './ui/primitives';
import { RichText } from './text';

type Kind = ActivityItem['type'];
const KINDS: { kind: Kind; label: string; icon: typeof Wrench }[] = [
  { kind: 'tool_call', label: 'Tool calls', icon: Wrench },
  { kind: 'thinking', label: 'Thinking', icon: Brain },
  { kind: 'status', label: 'Status', icon: Radio },
  { kind: 'message', label: 'Messages', icon: MessageSquare },
  { kind: 'artifact', label: 'Artifacts', icon: Package },
  { kind: 'decision', label: 'Decisions', icon: CircleDot },
];
const ICON: Record<EntryIcon, typeof Wrench> = {
  read: FileText,
  write: FilePen,
  command: SquareTerminal,
  ask: MessagesSquare,
  save: Package,
  question: CircleDot,
  tool: Wrench,
  think: Brain,
  life: Radio,
  message: MessageSquare,
  status: Radio,
};

/** Text the system wrote (a command, output, a path), in a box that scrolls rather than run the page long. */
function Block({ detail }: { detail: Detail }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-xs text-ink3">{detail.label}</div>
      {detail.mono ? (
        <pre className="measured m-0 max-h-72 overflow-auto well p-3 text-xs leading-5 break-words whitespace-pre-wrap text-ink2 scroll-thin">
          {detail.text}
        </pre>
      ) : (
        <div className="max-h-72 overflow-auto well p-3 text-[13px] break-words text-ink2 scroll-thin">
          <RichText text={detail.text} />
        </div>
      )}
      {detail.cut && (
        <p className="m-0 text-xs text-ink3">
          Cut off here. The feed keeps only the start of what came back.
        </p>
      )}
    </div>
  );
}

/** The recorded events behind a row, as they came, for an administrator. */
function RawEvent({ items }: { items: readonly ActivityItem[] }) {
  return (
    <Disclosure quiet title={items.length > 1 ? 'Raw events' : 'Raw event'}>
      <pre className="measured m-0 max-h-80 overflow-auto rounded-control border border-line p-3 text-xs leading-5 break-words whitespace-pre-wrap text-ink3 scroll-thin">
        {items.map(rawForDisplay).join('\n\n')}
      </pre>
    </Disclosure>
  );
}

function Row({ entry: e, showAgent }: { entry: Entry; showAgent: boolean }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const Icon = e.state === 'failed' ? XCircle : ICON[e.icon];
  const quiet = e.kind === 'lifecycle';
  const right =
    e.state === 'running' ? (
      <span className="inline-flex items-center gap-1 text-xs text-info">
        <CircleDashed className="size-3.5" aria-hidden />
        Working
      </span>
    ) : e.state === 'failed' ? (
      <span className="text-xs font-medium text-bad">Failed</span>
    ) : e.durationMs !== undefined && e.durationMs >= 1000 ? (
      <span className="measured text-xs text-ink3" title="From the call to its result">
        {duration(e.durationMs)}
      </span>
    ) : null;

  const head = (open: boolean) => (
    <>
      <time className="measured pt-0.5 text-xs text-ink3 max-sm:hidden" dateTime={e.at}>
        {clockTime(e.at)}
      </time>
      <Icon
        className={cn(
          'mt-[3px] size-3.5',
          e.state === 'failed' ? 'text-bad' : e.state === 'running' ? 'text-info' : 'text-ink3',
        )}
        aria-hidden
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {showAgent && e.agent && <RoleChip role={e.agent.role} />}
          <span
            className={cn(
              'min-w-0',
              quiet ? 'text-[13px] text-ink2' : 'text-sm text-ink',
              e.state === 'failed' && 'text-bad',
              e.kind === 'thinking' && 'text-ink2',
            )}
          >
            {e.title}
          </span>
          {e.meta && <span className="measured text-xs text-ink3">{e.meta}</span>}
          {e.code && (
            <code className="measured max-w-full min-w-0 truncate rounded-md bg-hover px-1.5 text-[13px] text-ink2">
              {e.code}
            </code>
          )}
        </div>
        {e.preview && !(open && e.details.some((d) => !d.mono)) && (
          <div className="truncate text-[13px] text-ink2" title={e.preview}>
            {e.preview}
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 pt-0.5">
        {/* A phone has no room for a column of times: the time sits with the state. */}
        <span className="flex flex-col items-end gap-0.5 sm:contents">
          <time className="measured text-xs text-ink3 sm:hidden" dateTime={e.at}>
            {clockTime(e.at).slice(0, 5)}
          </time>
          {right}
        </span>
        {e.details.length > 0 || e.items.length > 0 ? (
          <ChevronRight
            className={cn(
              'size-4 text-ink3 transition-transform duration-200 ease-out',
              open && 'rotate-90',
            )}
            aria-hidden
          />
        ) : null}
      </div>
    </>
  );

  const grid =
    'grid grid-cols-[0.875rem_minmax(0,1fr)_auto] gap-x-3 sm:grid-cols-[3.75rem_0.875rem_minmax(0,1fr)_auto]';
  return (
    <li className="border-b border-line">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
        className={cn(
          grid,
          'w-full items-start px-2 py-2 text-left transition-colors duration-150 hover:bg-hover',
        )}
      >
        {head(open)}
      </button>
      {open && (
        <div id={panel} className={cn(grid, 'animate-fade px-2 pb-3')}>
          <div className="col-span-3 col-start-1 flex min-w-0 flex-col gap-3 sm:col-span-2 sm:col-start-3">
            {e.details.map((d, i) => (
              <Block key={`${d.label}${i}`} detail={d} />
            ))}
            {e.tool && (
              <div className="text-xs text-ink3">
                Tool <span className="measured text-ink2">{e.tool}</span>
              </div>
            )}
            <RawEvent items={e.items} />
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * The account of what a run's agents did, one row per action: a call and its result together, in plain words, with the
 * output and the raw event a click away. The agents' own plumbing waits behind "Technical steps". It follows new
 * activity unless you scroll up to read, and it says plainly when the connection is not live.
 */
export function ActivityFeed({
  runId,
  agentRole,
  compact,
}: {
  runId: string;
  /** Only this agent's activity (its role, as the feed names it). */
  agentRole?: string;
  /** Fits a side panel: no minimum height, and the list takes the room it is given. */
  compact?: boolean;
}) {
  const feed = useActivity(runId);
  const run = useRun(runId);
  const ended = run.data ? !RUN_STATUS[run.data.status].active : false;
  const [kinds, setKinds] = useState<Set<Kind>>(new Set());
  const [agent, setAgent] = useState(agentRole ?? '');
  const [technical, setTechnical] = useState(false);
  const [follow, setFollow] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);

  const agents = useMemo(
    () => [...new Set(feed.items.map((i) => i.agent?.role).filter((r): r is string => !!r))].sort(),
    [feed.items],
  );
  const entries = useMemo(() => buildEntries(feed.items, { ended }), [feed.items, ended]);
  const mine = useMemo(
    () => entries.filter((e) => !agent || e.agent?.role === agent),
    [entries, agent],
  );
  const rows = useMemo(
    () => mine.filter((e) => entryShown(e, kinds, technical)),
    [mine, kinds, technical],
  );
  const hidden = useMemo(
    () => mine.filter((e) => e.technical && entryShown(e, kinds, true)).length,
    [mine, kinds],
  );

  // Any new item, a result for a call already on screen included, keeps the end in view while following.
  // Only the list scrolls: following never moves the page under the person reading it.
  useEffect(() => {
    const el = scroller.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  }, [feed.items.length, rows.length, follow]);

  const toggle = (k: Kind) =>
    setKinds((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className={cn('flex flex-col', compact ? 'min-h-0 flex-1' : 'min-h-[420px] gap-3')}>
      {feed.status !== 'live' && (
        <Notice
          tone={feed.status === 'connecting' ? 'info' : 'warn'}
          className={cn(compact && 'mx-4 mt-3')}
        >
          {feed.status === 'connecting'
            ? 'Connecting to the live feed…'
            : feed.status === 'reconnecting'
              ? 'The live feed dropped. Reconnecting; anything you missed will appear when it is back.'
              : `The live feed is off${feed.reason ? `: ${feed.reason}` : ''}. Reload to reconnect.`}
        </Notice>
      )}
      <div
        className={cn(
          'flex flex-wrap items-center gap-2 border-b border-line',
          compact ? 'px-4 py-3' : 'pb-3',
        )}
      >
        {/* The filters scroll sideways on a narrow screen rather than wrap into a block. */}
        <div
          className={cn(
            'flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none]',
            compact
              ? '-ml-4 flex-1 basis-0 pl-4'
              : '-mx-4 basis-full px-4 md:mx-0 md:flex-1 md:basis-0 md:flex-wrap md:px-0',
          )}
        >
          {KINDS.map((k) => (
            <Chip key={k.kind} active={kinds.has(k.kind)} onClick={() => toggle(k.kind)}>
              <k.icon className="size-3.5" aria-hidden /> {k.label}
            </Chip>
          ))}
          <Chip
            active={technical}
            onClick={() => setTechnical(!technical)}
            title="Loading tools, turns starting and ending: the agents' own plumbing"
            {...(hidden > 0 && !technical ? { count: hidden } : {})}
          >
            <Settings2 className="size-3.5" aria-hidden /> Technical steps
          </Chip>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {!agentRole && agents.length > 1 && (
            <Select
              aria-label="Agent"
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              className="w-40"
            >
              <option value="">All agents</option>
              {agents.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </Select>
          )}
          <Button
            size="sm"
            variant={follow ? 'secondary' : 'ghost'}
            aria-pressed={follow}
            onClick={() => setFollow(!follow)}
          >
            {follow ? 'Following' : 'Paused'}
          </Button>
        </div>
      </div>

      <div
        ref={scroller}
        className={cn('min-h-0 flex-1 overflow-y-auto scroll-thin', !compact && 'max-h-[60vh]')}
        // Reading history is a decision to stop following; getting back to the end resumes it.
        onScroll={(e) => {
          const el = e.currentTarget;
          const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (!atEnd && follow) setFollow(false);
          if (atEnd && !follow) setFollow(true);
        }}
      >
        {feed.loading ? (
          <div className={cn('flex flex-col gap-3 py-3', compact && 'px-4')}>
            {[0, 1, 2, 3].map((n) => (
              <Skeleton key={n} className="h-8" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="size-8" aria-hidden />}
            title={feed.items.length ? 'Nothing matches these filters' : 'No activity yet'}
          >
            {feed.items.length
              ? hidden > 0 && !technical
                ? 'Turn on technical steps, or clear a filter, to see more'
                : 'Clear a filter to see everything'
              : 'What the agents do, think and say appears here as they work'}
          </EmptyState>
        ) : (
          <ul className={cn('m-0 list-none p-0', compact && 'px-2')}>
            {rows.map((e) => (
              <Row key={e.id} entry={e} showAgent={!agentRole} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
