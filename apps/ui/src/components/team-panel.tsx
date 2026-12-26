import type { Pack, Run } from '@kramahq/contract';
import { useMemo } from 'react';
import { useAgentDefinitions, useBackends } from '@/api/queries';
import { agentSetup } from '@/lib/agent-setup';
import { cn } from '@/lib/cn';
import { pluralise } from '@/lib/format';
import { teamOfPack } from '@/lib/team-map';
import { TeamMap } from './team-map';
import { Disclosure, Fact } from './ui/primitives';

/**
 * Who is on the run, as a picture (`TeamMap`). A pack that still has a roster shows its roles. With `run` it also says
 * what the run recorded, and warns when that is not what the pack declares. Phases are not shown here: they appear when
 * the orchestrator plans.
 *
 * `compact` is for a side column; `flat` drops the card, for use inside another card.
 */
export function TeamPanel({
  pack,
  run,
  flat,
  compact,
}: {
  pack: Pack | undefined;
  run?: Run;
  flat?: boolean;
  compact?: boolean;
}) {
  const backends = useBackends().data?.items;
  const definitions = useAgentDefinitions().data?.items;
  const agents = useMemo(
    () => (pack ? teamOfPack(pack, backends ?? [], definitions ?? []) : []),
    [pack, backends, definitions],
  );
  const declared = pack?.orchestrator
    ? agentSetup(pack.agents?.[pack.orchestrator], backends ?? [], definitions ?? []).backend
    : undefined;
  return (
    <div className={cn('flex min-w-0 flex-col gap-3', !flat && 'panel p-4')}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="label m-0">Team</h2>
        {agents.length > 1 && (
          <span className="text-xs text-ink3">{pluralise(agents.length, 'agent')}</span>
        )}
      </div>
      {run && declared && declared !== run.orchestrator.backend && (
        <p
          role="status"
          className="m-0 rounded-control border border-warn/35 bg-warn/8 p-2 text-[13px] text-ink2"
        >
          The pack declares {declared}, but this run records {run.orchestrator.backend}. The active
          backend is not confirmed.
        </p>
      )}
      {agents.length > 0 ? (
        <TeamMap agents={agents} size={compact ? 'compact' : 'normal'} />
      ) : (
        <p className="m-0 text-sm text-ink3">No team information for this pack.</p>
      )}
      {run && (
        <Disclosure quiet title="Recorded for this run">
          <dl className="m-0 grid grid-cols-2 gap-3">
            <Fact label="Backend" wrap>
              <span className="measured text-[13px]">{run.orchestrator.backend}</span>
            </Fact>
            {run.orchestrator.model && (
              <Fact label="Model" wrap>
                <span className="measured text-[13px]">{run.orchestrator.model}</span>
              </Fact>
            )}
            <Fact label="Delegation" wrap>
              {run.orchestrator.delegation === 'native' ? 'Native agent calls' : 'Krama relay'}
            </Fact>
          </dl>
        </Disclosure>
      )}
    </div>
  );
}
