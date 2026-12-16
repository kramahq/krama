import { Link } from '@tanstack/react-router';
import type { Decision, Pack, Run } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { ListOrdered, Pause, Play, Waypoints, WifiOff } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useState, type PointerEvent } from 'react';
import { useActivity } from '@/api/live';
import { usePack, useRunDecisionHistory } from '@/api/queries';
import { AttachmentStrip } from '@/components/run-attachments';
import { DecisionCard } from '@/components/decision-card';
import { RunDeliverables } from '@/components/run-deliverables';
import { Button, Segmented, Skeleton } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { clockTime } from '@/lib/format';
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
import { LoadError } from '@/pages/errors';
import { AgentPanel, YouPanel } from './agent-panel';
import { Stage } from './stage-svg';
import { useNow } from './use-now';
import { usePlayback, type Speed } from './use-playback';

const TICK: Partial<Record<Beat['kind'], string>> = {
  need_you: 'bg-warn',
  failed: 'bg-bad',
  done: 'bg-ok',
};

const NO_DECISIONS: Decision[] = [];

const SPEEDS = [
  { value: '1x', label: '1x' },
  { value: '2x', label: '2x' },
  { value: '4x', label: '4x' },
] as const;

/** The run as a team at work. Loads what it needs, then hands a built story to the stage. */
export function LiveView({ run, onShowDetails }: { run: Run; onShowDetails?: () => void }) {
  const pack = usePack(run.pack.id);
  const feed = useActivity(run.id);
  const decisions = useRunDecisionHistory(run.id);

  if (feed.error) return <LoadError error={feed.error} retry={feed.retry} />;
  if (decisions.isError)
    return <LoadError error={decisions.error} retry={() => void decisions.refetch()} />;
  if (feed.loading || decisions.isLoading || pack.isLoading)
    return (
      <div className="flex flex-col gap-4 px-4 pb-8 md:px-7" aria-busy="true">
        <Skeleton className="h-[360px]" />
        <Skeleton className="h-10 w-2/3" />
      </div>
    );
  return (
    <>
      {(feed.status === 'reconnecting' || feed.status === 'disconnected') && (
        <div
          role="status"
          className={cn(
            'mx-4 mb-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm md:mx-7',
            feed.status === 'disconnected'
              ? 'border-bad/30 bg-bad/8 text-bad'
              : 'border-warn/30 bg-warn/10 text-warn',
          )}
        >
          <WifiOff className="size-4 shrink-0" aria-hidden />
          {feed.status === 'reconnecting'
            ? 'The live feed dropped. Reconnecting; anything you missed will appear when it is back.'
            : `The live feed is off${feed.reason ? `: ${feed.reason}` : ''}. Reload to reconnect.`}
        </div>
      )}
      <LiveStage
        run={run}
        onShowDetails={onShowDetails}
        pack={pack.data}
        items={feed.items}
        decisions={decisions.data?.items ?? NO_DECISIONS}
      />
    </>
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

  return (
    <div
      role="region"
      aria-label="Live view"
      aria-describedby="live-keys"
      tabIndex={0}
      className="flex flex-col gap-3 px-4 pb-6 outline-offset-[-2px] md:px-7"
    >
      <span id="live-keys" className="sr-only">
        Left and right arrow keys step through the moments. Space pauses.
      </span>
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

      <Caption id={beat?.id ?? 'none'} text={caption} />
      <p className="m-0 -mt-2 min-h-4 text-xs text-ink3" data-testid="countdown">
        {countdown}
      </p>
      {onShowDetails && <AttachmentStrip ids={run.input.attachments} onShow={onShowDetails} />}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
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
        <div className="min-w-[160px] flex-1">
          <Timeline model={model} shown={pb.shown} onPick={pb.goTo} onDrag={drag} />
        </div>
        <span className="sr-only">
          {beat
            ? `Moment ${pb.shown + 1} of ${model.beats.length}, ${clockTime(beat.at)}${pb.following ? '' : ', not the latest'}`
            : 'No moments yet'}
        </span>
        {beat && (
          <span className="font-mono text-[11px] text-ink3" aria-hidden title={clockTime(beat.at)}>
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
        <Button size="sm" variant="ghost" aria-pressed={asList} onClick={() => setAsList(!asList)}>
          {asList ? (
            <Waypoints className="size-3.5" aria-hidden />
          ) : (
            <ListOrdered className="size-3.5" aria-hidden />
          )}
          {asList ? 'Show as stage' : 'Show as list'}
        </Button>
      </div>

      {open[0] && <DecisionCard key={open[0].id} decision={open[0]} />}
      {!open[0] && !active && <RunDeliverables runId={run.id} />}
      {open.length > 1 && (
        <p className="m-0 text-sm text-ink2">
          {open.length - 1} more {open.length === 2 ? 'question is' : 'questions are'} waiting in
          the{' '}
          <Link to="/inbox" className="text-ink underline decoration-line2 underline-offset-2">
            Inbox
          </Link>
          .
        </p>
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
    <div className="relative h-[3.4rem]">
      <p
        aria-live="polite"
        aria-atomic="true"
        data-testid="caption"
        className="absolute inset-0 m-0 line-clamp-2 font-serif text-[21px] leading-[1.28] font-normal"
      >
        <span key={id} className="stage-caption">
          {text}
        </span>
      </p>
      {shown.prev && (
        <p
          aria-hidden
          className="stage-caption-out pointer-events-none absolute inset-0 m-0 line-clamp-2 font-serif text-[21px] leading-[1.28] font-normal"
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
      className="flex h-8 touch-none items-end gap-px overflow-x-auto scroll-thin"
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
            className="group flex h-full min-w-[6px] flex-1 items-end"
          >
            <span
              className={cn(
                'w-full rounded-sm transition-[height] duration-150',
                current ? 'h-full bg-ink' : 'h-3/5 group-hover:h-4/5',
                !current && (TICK[b.kind] ?? 'bg-line2'),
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
      <p className="m-0 rounded-card border border-line bg-panel p-4 text-sm text-ink2">
        Nothing has happened yet.
      </p>
    );
  return (
    <ol
      aria-label="What happened"
      className="m-0 max-h-[440px] list-none overflow-y-auto rounded-card border border-line bg-panel p-0 scroll-thin"
    >
      {model.beats.map((b, i) => (
        <li
          key={b.id}
          aria-current={i === shown ? 'step' : undefined}
          className={cn('border-b border-line last:border-b-0', i === shown && 'bg-raised')}
        >
          <button
            type="button"
            onClick={() => onPick(i)}
            className="flex w-full items-baseline gap-3 px-4 py-2 text-left text-sm"
          >
            <time className="w-[66px] shrink-0 font-mono text-[11px] text-ink3" dateTime={b.at}>
              {clockTime(b.at)}
            </time>
            <span className={cn(i === shown && 'font-medium')}>{b.caption}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}
