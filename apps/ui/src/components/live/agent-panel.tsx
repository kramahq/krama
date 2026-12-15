import type { Decision } from '@kramahq/contract';
import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { ActivityFeed } from '@/components/activity-feed';
import { DecisionCard } from '@/components/decision-card';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { RichText } from '@/components/text';
import { relativeTime } from '@/lib/format';
import {
  STATE_LABEL,
  backendLabel,
  doingNow,
  stateOf,
  statesAt,
  type StageModel,
} from '@/lib/stage';

const TONE = {
  idle: 'neutral',
  working: 'info',
  waiting: 'warn',
  sleeping: 'neutral',
  failed: 'bad',
  done: 'ok',
} as const;

function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <button
        type="button"
        aria-label="Close panel"
        tabIndex={-1}
        className="absolute inset-0 bg-black/30"
        onClick={onClose}
      />
      <aside
        ref={box}
        className="absolute inset-y-0 right-0 flex w-[440px] max-w-[92vw] flex-col border-l border-line bg-panel shadow-xl"
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <h2 className="m-0 min-w-0 flex-1 truncate font-serif text-xl font-normal">{title}</h2>
          <Button data-autofocus variant="ghost" size="sm" aria-label="Close" onClick={onClose}>
            <X className="size-4" aria-hidden />
          </Button>
        </div>
        {children}
      </aside>
    </div>
  );
}

/** A teammate's side panel: who it is, what it is doing now, and its own activity. */
export function AgentPanel({
  runId,
  model,
  index,
  id,
  onClose,
}: {
  runId: string;
  model: StageModel;
  index: number;
  id: string;
  onClose: () => void;
}) {
  const m = model.agents.find((a) => a.id === id);
  const state = stateOf(statesAt(model, index), id);
  if (!m) return null;
  return (
    <Sheet title={m.label} onClose={onClose}>
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={TONE[state]} dot>
            {state === 'waiting'
              ? 'Waiting'
              : STATE_LABEL[state][0]!.toUpperCase() + STATE_LABEL[state].slice(1)}
          </Badge>
          <span className="text-sm text-ink2">{m.lead ? 'Leads the team' : m.role}</span>
        </div>
        <p className="m-0 text-[15px]" aria-label="Doing now">
          {doingNow(model, index, id)}
        </p>
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-ink3">Role</dt>
          <dd className="m-0">{m.lead ? 'Orchestrator' : m.role}</dd>
          <dt className="text-ink3">Backend</dt>
          <dd className="m-0 font-mono">{backendLabel(m.backend) ?? 'Not known yet'}</dd>
          <dt className="text-ink3">Model</dt>
          <dd className="m-0 font-mono">{m.model ?? 'Not known yet'}</dd>
        </dl>
        {m.description && <p className="m-0 text-sm text-ink2">{m.description}</p>}
      </div>
      <div className="px-4 pt-3 text-[11px] tracking-wide text-ink3 uppercase">Recent activity</div>
      <ActivityFeed runId={runId} agentRole={m.role} compact />
    </Sheet>
  );
}

/** Your side panel: what the run has asked of you, and what you answered. */
export function YouPanel({
  decisions,
  onClose,
}: {
  decisions: readonly Decision[];
  onClose: () => void;
}) {
  const open = decisions.filter((d) => d.status === 'pending');
  const closed = decisions.filter((d) => d.status !== 'pending');
  return (
    <Sheet title="You" onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 scroll-thin">
        {decisions.length === 0 && (
          <p className="m-0 text-sm text-ink2">This run has not asked you anything.</p>
        )}
        {open.map((d) => (
          <DecisionCard key={d.id} decision={d} />
        ))}
        {closed.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-[11px] tracking-wide text-ink3 uppercase">Answered</div>
            {closed.map((d) => {
              const label = d.options.find((o) => o.id === d.resolution?.optionId)?.label;
              return (
                <Card key={d.id} className="p-3 text-sm">
                  <div className="font-medium">{d.title}</div>
                  <div className="mt-0.5 text-ink2">
                    {d.resolution
                      ? `${label ?? d.resolution.optionId} · ${d.resolution.by.name ?? d.resolution.by.id} · ${relativeTime(d.resolution.at)}`
                      : d.status}
                  </div>
                  {d.resolution?.input && (
                    <RichText text={d.resolution.input} className="mt-1 text-ink2" />
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </Sheet>
  );
}
