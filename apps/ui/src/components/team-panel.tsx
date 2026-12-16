import type { BackendDescriptor, Pack, Run } from '@kramahq/contract';
import { Bot } from 'lucide-react';
import { Fragment, useState } from 'react';
import { useAgentDefinitions, useBackends } from '@/api/queries';
import { agentSetup, type SetupDefinition } from '@/lib/agent-setup';
import { cn } from '@/lib/cn';
import { Button, RoleChip } from './ui/primitives';

function GraphNode({
  pack,
  id,
  hint,
  depth,
  trail,
  backends,
  definitions,
  shared,
  setup: showSetup,
}: {
  pack: Pack;
  id: string;
  hint?: string | undefined;
  depth: number;
  trail: string[];
  backends: BackendDescriptor[];
  definitions: SetupDefinition[];
  shared: Set<string>;
  setup: boolean;
}) {
  const a = pack.agents?.[id];
  // Each level steps in by the same amount, with a hairline that ties the agents to the one that calls them.
  const indent = { marginLeft: `${Math.max(0, depth - 1) * 1.25}rem` };
  if (!a)
    return (
      <li
        role="status"
        style={indent}
        className={cn('py-1.5 text-[13px] text-bad', depth > 0 && 'border-l border-line pl-5')}
      >
        Unknown agent reference: {id}
      </li>
    );
  const loop = trail.includes(id);
  const setup = agentSetup(a, backends, definitions);
  return (
    <Fragment>
      <li
        style={indent}
        className={cn(
          'flex min-w-0 flex-col gap-1 py-1.5',
          depth > 0 && 'border-l border-line pl-5',
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <RoleChip role={a.role ?? id} />
          {showSetup && a.role && a.role !== id && (
            <span className="measured text-xs text-ink3">{id}</span>
          )}
          {showSetup && shared.has(id) && (
            <span className="text-xs text-ink3">shared instance</span>
          )}
          {loop && <span className="text-xs text-bad">cycle</span>}
        </div>
        {a.description && <div className="text-[13px] text-ink2">{a.description}</div>}
        {showSetup && (
          <div className="flex flex-wrap gap-x-3 text-[13px] text-ink3">
            <span>{setup.source}</span>
            <span>{setup.backend ?? 'Backend not resolved'}</span>
            {setup.model && <span className="measured">{setup.model}</span>}
          </div>
        )}
        {hint && <div className="text-[13px] text-ink3">When to use: {hint}</div>}
      </li>
      {!loop &&
        a.subAgents?.map((s) => (
          <GraphNode
            key={`${id}>${s.agent}`}
            pack={pack}
            id={s.agent}
            hint={s.hint}
            depth={depth + 1}
            trail={[...trail, id]}
            backends={backends}
            definitions={definitions}
            shared={shared}
            setup={showSetup}
          />
        ))}
    </Fragment>
  );
}

/**
 * Who is on the run. A pack with an agent graph shows the orchestrator and the agents it can call, with the hints, as
 * nested. A pack that still has a roster shows its roles. Phases are not shown here: they appear when the orchestrator plans.
 *
 * It answers "who does the work" first: each agent's role and what it does. Where each agent comes from, its backend
 * and its model are one step away behind "Setup", open from the start where `setup` is passed (the screens where a
 * pack is reviewed). `flat` drops the card, for use inside another card.
 */
export function TeamPanel({
  pack,
  run,
  flat,
  setup: setupOpen = false,
}: {
  pack: Pack | undefined;
  run?: Run;
  flat?: boolean;
  setup?: boolean;
}) {
  const [showSetup, setShowSetup] = useState(setupOpen);
  const graph = !!(pack?.agents && pack.orchestrator);
  const backends = useBackends();
  const definitions = useAgentDefinitions();
  const descriptors = backends.data?.items ?? [];
  const agents: SetupDefinition[] = definitions.data?.items ?? [];
  const root = pack?.orchestrator
    ? agentSetup(pack.agents?.[pack.orchestrator], descriptors, agents)
    : undefined;
  const incoming = new Map<string, number>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const child of pack?.agents?.[id]?.subAgents ?? []) {
      incoming.set(child.agent, (incoming.get(child.agent) ?? 0) + 1);
      visit(child.agent);
    }
  };
  if (pack?.orchestrator) visit(pack.orchestrator);
  const shared = new Set([...incoming].filter(([, n]) => n > 1).map(([id]) => id));
  return (
    <div
      className={cn(
        'flex flex-col gap-3',
        !flat && 'rounded-card border border-line bg-raised p-4',
      )}
    >
      <div className="flex min-h-8 items-center justify-between gap-2">
        <div className="label flex items-center gap-2">
          <Bot className="size-3.5" aria-hidden /> Team
        </div>
        {(graph || run) && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={showSetup}
            onClick={() => setShowSetup((v) => !v)}
          >
            {showSetup ? 'Hide setup' : 'Setup'}
          </Button>
        )}
      </div>
      {run && showSetup && (
        <div className="flex flex-wrap items-baseline gap-x-3 text-sm text-ink2">
          <span>
            Recorded backend: <span className="measured text-ink">{run.orchestrator.backend}</span>
          </span>
          {run.orchestrator.model && (
            <span className="measured text-[13px] text-ink3">{run.orchestrator.model}</span>
          )}
        </div>
      )}
      {run && root?.backend && root.backend !== run.orchestrator.backend && (
        <p
          role="status"
          className="m-0 rounded-control border border-warn/35 bg-warn/8 p-2 text-[13px] text-ink2"
        >
          The pack declares {root.backend}, but this run records {run.orchestrator.backend}. The
          active backend is not confirmed.
        </p>
      )}
      {run && showSetup && (
        <p className="m-0 text-[13px] text-ink3">
          Delegation:{' '}
          {run.orchestrator.delegation === 'native' ? 'Native agent calls' : 'Krama relay'}
        </p>
      )}
      {pack?.agents && pack.orchestrator ? (
        <ul className="m-0 flex list-none flex-col p-0">
          <GraphNode
            pack={pack}
            id={pack.orchestrator}
            depth={0}
            trail={[]}
            backends={descriptors}
            definitions={agents}
            shared={shared}
            setup={showSetup}
          />
        </ul>
      ) : pack?.roster?.length ? (
        <>
          <p className="m-0 text-[13px] text-ink3">
            Role-based pack. Agent backends are resolved when the run starts.
          </p>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
            {pack.roster.map((r) => (
              <li key={r.role} className="flex items-center gap-1.5">
                <RoleChip role={r.role} />
                {r.optional && <span className="text-xs text-ink3">optional</span>}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="text-sm text-ink3">No team information for this pack.</div>
      )}
    </div>
  );
}
