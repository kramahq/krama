import { Link } from '@tanstack/react-router';
import type { Pack } from '@kramahq/contract';
import { useMemo } from 'react';
import { useAgentDefinitions, useBackends, useCapabilities, useSystemHealth } from '@/api/queries';
import type { RunTargetState } from '@/lib/placement';
import {
  healthBadge,
  machineName,
  neededAgents,
  readiness,
  type Readiness,
} from '@/lib/system-health';
import { Badge, Card, Notice, buttonStyle } from './ui/primitives';

/** Whether the agents a pack needs can run where this run would go. Empty while it is not known. */
export function useReadiness(pack: Pack | undefined, target: RunTargetState): Readiness[] {
  const backends = useBackends();
  const definitions = useAgentDefinitions();
  const health = useSystemHealth();
  const caps = useCapabilities();
  const hosted = caps.data?.features.placement?.hosted === true;
  return useMemo(
    () =>
      pack
        ? readiness(
            neededAgents(pack, backends.data?.items ?? [], definitions.data?.items ?? []),
            health.data?.machines ?? [],
            target,
            hosted,
          )
        : [],
    [pack, backends.data, definitions.data, health.data, target, hosted],
  );
}

/** What stands in the way of a run that is about to start. It does not stop the person: they may know better. */
export function ReadinessWarning({ items }: { items: readonly Readiness[] }) {
  const blocked = items.filter((r) => r.blocked);
  if (blocked.length === 0) return null;
  const names = new Intl.ListFormat('en-GB').format(blocked.map((r) => r.label));
  return (
    <Notice
      tone="warn"
      title={`${names} ${blocked.length === 1 ? 'is' : 'are'} not ready, so this run would stop`}
      action={
        <Link
          to="/health"
          search={{ agent: blocked[0]!.backend }}
          className={buttonStyle({ size: 'sm' })}
        >
          See what is missing
        </Link>
      }
    >
      {blocked.map((r) => (
        <p key={r.backend} className="m-0">
          {r.label} on {machineName(r.machine)}: {lower(r.health.summary)}.
        </p>
      ))}
    </Notice>
  );
}

/** The agents of a pack beside the form, each with whether it can run. */
export function AgentReadiness({ items }: { items: readonly Readiness[] }) {
  if (items.length === 0) return null;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="label">Agents it needs</div>
        <Link to="/health" className="text-[13px] text-ink2 hover:text-ink">
          System health
        </Link>
      </div>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {items.map((r) => {
          const badge = healthBadge(
            // Its own key is what it uses, so the machine's sign-in does not matter.
            r.health.state === 'needs_sign_in' && r.ownCredential
              ? { ...r.health, state: 'ready' }
              : r.health,
          );
          return (
            <li
              key={r.backend}
              className="flex flex-wrap items-center justify-between gap-2 text-sm"
            >
              <span className="min-w-0">
                {r.label} <span className="text-[13px] text-ink3">on {machineName(r.machine)}</span>
              </span>
              <Badge tone={badge.tone} {...(badge.live ? { dot: true } : {})}>
                {badge.label}
              </Badge>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
