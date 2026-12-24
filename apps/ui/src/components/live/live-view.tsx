import { Link } from '@tanstack/react-router';
import type { Decision, Pack, Run } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { ListOrdered, Pause, Play, Waypoints } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useState, type PointerEvent } from 'react';
import { useActivity } from '@/api/live';
import { usePack, useRunDecisionHistory } from '@/api/queries';
import { AttachmentStrip } from '@/components/run-attachments';
import { DecisionCard } from '@/components/decision-card';
import { RunDeliverables } from '@/components/run-deliverables';
import { FollowUpComposer } from '@/components/run-follow-up';
import { ProgressLine } from '@/components/run-progress';
import { Button, Card, Notice, Segmented, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { clockTime } from '@/lib/format';
import { followUpGate, progressNote } from '@/lib/follow-ups';
import { RUN_STATUS } from '@/lib/status';
import {
  YOU,
  buildStage,
  formatSpan,
  stateOf,
  statesAt,
  teamFromPack,
  type Beat,
  type StageModel,
} from '@/lib/stage';
import { AgentPanel, YouPanel } from './agent-panel';
import { Stage } from './stage-svg';
import { useNow } from './use-now';
import { usePlayback, type Speed } from './use-playback';

const TICK: Partial<Record<Beat['kind'], string>> = {
  need_you: 'bg-accent',
  failed: 'bg-bad',
  done: 'bg-ok',
};

const NO_DECISIONS: Decision[] = [];

const SPEEDS = [
  { value: '1x', label: '1x' },
  { value: '2x', label: '2x' },
  { value: '4x', label: '4x' },
] as const;

/** The Live view could not load what it shows: say what happened in place of it, and offer to try again. */
function Failed({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <Notice
      tone="bad"
      title="Something went wrong"
      action={
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      }
    >
      {error instanceof Error ? error.message : 'The activity of this run did not load.'}
    </Notice>
  );
}

/** The run as a team at work. Loads what it needs, then hands a built story to the stage. */
export function LiveView({ run, onShowDetails }: { run: Run; onShowDetails?: () => void }) {
  const pack = usePack(run.pack.id);
  const feed = useActivity(run.id);
  const decisions = useRunDecisionHistory(run.id);

  if (feed.error) return <Failed error={feed.error} retry={feed.retry} />;
  if (decisions.isError)
    return <Failed error={decisions.error} retry={() => void decisions.refetch()} />;
  if (feed.loading || decisions.isLoading || pack.isLoading)
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-[22rem] rounded-card" />
        <Skeleton className="h-5 w-2/3 self-center" />
      </div>
    );
  return (
    <div className="flex flex-col gap-3">
      {(feed.status === 'reconnecting' || feed.status === 'disconnected') && (
        <Notice tone="warn">
          {feed.status === 'reconnecting'
            ? 'The live feed dropped. Reconnecting; anything you missed will appear when it is back.'
            : `The live feed is off${feed.reason ? `: ${feed.reason}` : ''}. Reload to reconnect.`}
        </Notice>
      )}
      <LiveStage
        run={run}
        onShowDetails={onShowDetails}
        pack={pack.data}
        items={feed.items}
        decisions={decisions.data?.items ?? NO_DECISIONS}
      />
    </div>
  );
}

function LiveStage({
  run,
  onShowDetails,
  pack,
  items,
  decisions,
}: {
  run: Run;
  onShowDetails: (() => void) | undefined;
  pack: Pack | undefined;
  items: readonly ActivityItem[];
  decisions: readonly Decision[];
}) {
  const team = useMemo(() => teamFromPack(pack, run), [pack, run]);
  const model = useMemo(
    () => buildStage({ run, team: team.length ? team : undefined, items, decisions }),
    [run, team, items, decisions],
  );
  const active = RUN_STATUS[run.status].active;
  const pb = usePlayback(model.beats.length, active);
  const [asList, setAsList] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const beat = pb.shown >= 0 ? model.beats[pb.shown] : undefined;
  const last = model.beats.length - 1;
  const open = decisions.filter((d) => d.status === 'pending');
  const lead = model.agents.find((a) => a.lead)!;
  const caption = beat
    ? beat.caption
    : active
      ? 'The team is getting ready…'
      : 'Nothing was recorded for this run.';

  // Asleep: when it wakes. The newest view takes the run's own word; an earlier one the beat's.
  const wakeAt = useMemo(() => {
    if (stateOf(statesAt(model, pb.shown), lead.id) !== 'sleeping') return undefined;
    if (pb.shown === last && run.wake) return run.wake.at;
    for (let i = pb.shown; i >= 0; i--) {
      const b = model.beats[i]!;
      if (b.kind === 'sleep') return b.until;
    }
    return undefined;
  }, [model, pb.shown, last, lead.id, run.wake]);

  // The keys work wherever focus is, so stepping does not lose them when a control it was on goes away.
  const onKey = useEffectEvent((e: globalThis.KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (t?.closest?.('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      pb.step(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === ' ' && !t?.closest?.('button, a, [role="radio"]')) {
      e.preventDefault();
      pb.toggle();
    }
  });
  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => onKey(e);
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // Dragging along the timeline shows the moment under the pointer.
  function drag(e: PointerEvent<HTMLDivElement>) {
    if (e.type === 'pointermove' && e.buttons !== 1) return;
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0 || model.beats.length === 0) return;
    const f = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    pb.goTo(Math.round(f * last));
  }

  const now = useNow(15_000, !!wakeAt);
  const countdown = wakeAt
    ? Date.parse(wakeAt) > now
      ? `Wakes in ${formatSpan(Date.parse(wakeAt) - now)}`
      : 'Waking up…'
    : '';
  const done = !open[0] && !active;
  const canAsk = followUpGate(run).show;
  const below = !!open[0] || done || open.length > 1;
  // What the lead last said is going on. Under the caption, unless the caption is already saying it.
  const note = useMemo(() => progressNote(items, run), [items, run]);
  const noteShown = !!note && !(beat && pb.following && beat.itemIds.includes(note.id));

  return (
    <div
      role="region"
      aria-label="Live view"
      aria-describedby="live-keys"
      tabIndex={0}
      className="flex flex-col rounded-card"
    >
      <span id="live-keys" className="sr-only">
        Left and right arrow keys step through the moments. Space pauses.
      </span>
      <Card className="overflow-hidden">
        {asList ? (
          <BeatList model={model} shown={pb.shown} onPick={pb.goTo} />
        ) : (
          <Stage
            model={model}
            index={pb.shown}
            selected={selected}
            onSelect={(id) => setSelected(id)}
          />
        )}

        <div className="flex flex-col items-center gap-1 px-4 pt-4 pb-3">
          <Caption id={beat?.id ?? 'none'} text={caption} />
          {countdown || !noteShown ? (
            <p
              className="measured m-0 min-h-5 text-center text-[13px] text-ink3"
              data-testid="countdown"
            >
              {countdown}
            </p>
          ) : (
            <ProgressLine note={note!} bare className="min-h-5 max-w-3xl text-balance" />
          )}
          {onShowDetails && <AttachmentStrip ids={run.input.attachments} onShow={onShowDetails} />}
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-2 border-t border-line px-3 py-2">
          {active && (
            <Button size="sm" aria-pressed={pb.following} onClick={pb.live}>
              <span
                className={cn('size-2 rounded-full', pb.following ? 'bg-ok' : 'bg-ink3')}
                aria-hidden
              />
              Live
            </Button>
          )}
          {(pb.replaying || (active && pb.following && model.beats.length > 0)) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={pb.toggle}
              aria-label={pb.replaying ? (pb.playing ? 'Pause replay' : 'Resume replay') : 'Pause'}
            >
              {pb.replaying && !pb.playing ? (
                <Play className="size-3.5" aria-hidden />
              ) : (
                <Pause className="size-3.5" aria-hidden />
              )}
              {pb.replaying ? (pb.playing ? 'Pause' : 'Resume') : 'Pause'}
            </Button>
          )}
          {/* On a phone the timeline takes a row of its own, under the buttons; only the CSS order moves. */}
          <div className="order-last min-w-0 basis-full md:order-none md:basis-0 md:flex-1">
            <Timeline model={model} shown={pb.shown} onPick={pb.goTo} onDrag={drag} />
          </div>
          <span className="sr-only">
            {beat
              ? `Moment ${pb.shown + 1} of ${model.beats.length}, ${clockTime(beat.at)}${pb.following ? '' : ', not the latest'}`
              : 'No moments yet'}
          </span>
          {beat && (
            <span
              className="measured px-1 text-xs text-ink3"
              aria-hidden
              title={clockTime(beat.at)}
            >
              {pb.shown + 1}/{model.beats.length}
            </span>
          )}
          {!active && !pb.following && (
            <Button size="sm" variant="ghost" onClick={pb.live}>
              Latest
            </Button>
          )}
          <Button size="sm" onClick={pb.replay} disabled={model.beats.length === 0}>
            <Play className="size-3.5" aria-hidden /> Replay
          </Button>
          {pb.replaying && (
            <Segmented
              label="Replay speed"
              value={`${pb.speed}x` as (typeof SPEEDS)[number]['value']}
              onChange={(v) => pb.setSpeed(Number.parseInt(v, 10) as Speed)}
              options={SPEEDS}
            />
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={asList}
            onClick={() => setAsList(!asList)}
          >
            {asList ? (
              <Waypoints className="size-3.5" aria-hidden />
            ) : (
              <ListOrdered className="size-3.5" aria-hidden />
            )}
            {asList ? 'Show as stage' : 'Show as list'}
          </Button>
        </div>
      </Card>

      {below && (
        <div className="flex flex-col gap-4 pt-4">
          {open[0] && <DecisionCard key={open[0].id} decision={open[0]} />}
          {done && <RunDeliverables runId={run.id} />}
          {canAsk && (
            <Card className="p-4">
              <FollowUpComposer run={run} />
            </Card>
          )}
          {open.length > 1 && (
            <p className="m-0 text-sm text-ink2">
              {open.length - 1} more {open.length === 2 ? 'question is' : 'questions are'} waiting
              in the{' '}
              <Link to="/inbox" className="text-ink underline decoration-line2 underline-offset-4">
                Inbox
              </Link>
              .
            </p>
          )}
        </div>
      )}

      {selected === YOU ? (
        <YouPanel decisions={decisions} onClose={() => setSelected(null)} />
      ) : selected ? (
        <AgentPanel
          runId={run.id}
          model={model}
          index={pb.shown}
          id={selected}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

const CAPTION = 'm-0 line-clamp-2 text-center text-lg leading-snug font-medium md:text-xl';

/** The sentence under the stage. Two lines are always kept, and a new sentence fades in over the one it replaces. */
function Caption({ id, text }: { id: string; text: string }) {
  const [shown, setShown] = useState({ id, text, prev: '' });
  if (shown.id !== id || shown.text !== text) setShown({ id, text, prev: shown.text });
  useEffect(() => {
    if (!shown.prev) return;
    const t = setTimeout(() => setShown((s) => ({ ...s, prev: '' })), 300);
    return () => clearTimeout(t);
  }, [shown.prev, shown.id]);
  return (
    <div className="relative h-[3.5rem] w-full max-w-2xl">
      <p
        aria-live="polite"
        aria-atomic="true"
        data-testid="caption"
        className={cn('absolute inset-0', CAPTION)}
      >
        <span key={id} className="stage-caption">
          {text}
        </span>
      </p>
      {shown.prev && (
        <p
          aria-hidden
          className={cn('stage-caption-out pointer-events-none absolute inset-0', CAPTION)}
        >
          {shown.prev}
        </p>
      )}
    </div>
  );
}

function Timeline({
  model,
  shown,
  onPick,
  onDrag,
}: {
  model: StageModel;
  shown: number;
  onPick: (i: number) => void;
  onDrag: (e: PointerEvent<HTMLDivElement>) => void;
}) {
  if (model.beats.length === 0)
    return <div className="h-6 rounded-md border border-dashed border-line2" aria-hidden />;
  return (
    <div
      role="group"
      aria-label="Timeline"
      className="scroll-thin flex h-6 touch-none items-end gap-px overflow-x-auto"
      onPointerDown={onDrag}
      onPointerMove={onDrag}
    >
      {model.beats.map((b, i) => {
        const current = i === shown;
        return (
          <button
            key={b.id}
            type="button"
            aria-label={`Moment ${i + 1} of ${model.beats.length}: ${b.caption}`}
            aria-current={current ? 'step' : undefined}
            title={b.caption}
            onClick={() => onPick(i)}
            className="group relative h-6 min-w-[3px] flex-1"
          >
            {/* Only the bar's scale moves, from its foot, so the row never changes size. */}
            <span
              className={cn(
                'absolute inset-x-0 bottom-0 h-full origin-bottom rounded-sm transition-transform duration-200 ease-out',
                current
                  ? 'scale-y-100 bg-ink'
                  : cn('scale-y-[0.45] group-hover:scale-y-75', TICK[b.kind] ?? 'bg-line2'),
              )}
            />
          </button>
        );
      })}
    </div>
  );
}

/** The same story as plain text: what the stage shows, in order. */
function BeatList({
  model,
  shown,
  onPick,
}: {
  model: StageModel;
  shown: number;
  onPick: (i: number) => void;
}) {
  if (model.beats.length === 0)
    return (
      <p className="m-0 bg-panel px-4 py-10 text-center text-sm text-ink2">
        Nothing has happened yet.
      </p>
    );
  return (
    <ol
      aria-label="What happened"
      className="scroll-thin m-0 max-h-[28rem] list-none divide-y divide-line overflow-y-auto border-b border-line p-0"
    >
      {model.beats.map((b, i) => (
        <li
          key={b.id}
          aria-current={i === shown ? 'step' : undefined}
          className={cn(i === shown && 'bg-hover')}
        >
          <button
            type="button"
            onClick={() => onPick(i)}
            className="flex w-full items-baseline gap-3 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-hover"
          >
            <time className="measured w-16 shrink-0 text-xs text-ink3" dateTime={b.at}>
              {clockTime(b.at)}
            </time>
            <span className={cn(i === shown && 'font-medium')}>{b.caption}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}
