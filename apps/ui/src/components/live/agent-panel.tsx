import type { Decision } from '@kramahq/contract';
import type { ReactNode } from 'react';
import { ActivityFeed } from '@/components/activity-feed';
import { DecisionCard } from '@/components/decision-card';
import { SidePanel } from '@/components/ui/overlay';
import { Badge, Card, Fact } from '@/components/ui/primitives';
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
  waiting: 'you',
  sleeping: 'neutral',
  failed: 'bad',
  done: 'ok',
} as const;

/**
 * A panel over the Live view: a sheet from the bottom on a phone, a panel on the right from a tablet up. Focus goes in
 * and stays there, Escape closes it, and focus returns to the agent that opened it. It is put on the body so that
 * nothing the page does to its own layout can move it.
 */
function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <SidePanel title={title} onClose={onClose} className="data-[side=right]:sm:max-w-md">
      {children}
    </SidePanel>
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
      <div className="flex shrink-0 flex-col gap-4 border-b border-line px-4 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={TONE[state]} dot>
            {state === 'waiting'
              ? 'Waiting'
              : STATE_LABEL[state][0]!.toUpperCase() + STATE_LABEL[state].slice(1)}
          </Badge>
          <span className="text-[13px] text-ink2">{m.lead ? 'Leads the team' : m.role}</span>
        </div>
        <p className="m-0 text-[15px]" aria-label="Doing now">
          {doingNow(model, index, id)}
        </p>
        <dl className="m-0 flex flex-wrap gap-x-8 gap-y-3">
          <Fact label="Role">{m.lead ? 'Orchestrator' : m.role}</Fact>
          <Fact label="Backend">
            <span className="measured">{backendLabel(m.backend) ?? 'Not known yet'}</span>
          </Fact>
          <Fact label="Model">
            <span className="measured">{m.model ?? 'Not known yet'}</span>
          </Fact>
        </dl>
        {m.description && <p className="m-0 text-sm text-ink2">{m.description}</p>}
      </div>
      <div className="label shrink-0 px-4 pt-3">Recent activity</div>
      <ActivityFeed runId={runId} agentRole={m.role} compact />
    </Sheet>
  );
}

/** What became of a question that is no longer open, in words. */
function outcome(d: Decision): string {
  if (!d.resolution) {
    const s = d.status.replace(/_/g, ' ');
    return s[0]!.toUpperCase() + s.slice(1);
  }
  const label = d.options.find((o) => o.id === d.resolution?.optionId)?.label;
  return `${label ?? d.resolution.optionId} by ${d.resolution.by.name ?? d.resolution.by.id}, ${relativeTime(d.resolution.at)}`;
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
      <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {decisions.length === 0 && (
          <p className="m-0 text-sm text-ink2">This run has not asked you anything.</p>
        )}
        {open.map((d) => (
          <DecisionCard key={d.id} decision={d} />
        ))}
        {closed.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="label">Answered</div>
            <Card className="flex flex-col divide-y divide-line">
              {closed.map((d) => (
                <div key={d.id} className="flex flex-col gap-0.5 px-3 py-2.5 text-sm">
                  <div className="font-medium">{d.title}</div>
                  <div className="text-[13px] text-ink2">{outcome(d)}</div>
                  {d.resolution?.input && (
                    <RichText text={d.resolution.input} className="mt-1 text-[13px] text-ink2" />
                  )}
                </div>
              ))}
            </Card>
          </div>
        )}
      </div>
    </Sheet>
  );
}
