import { useState } from 'react';
import type { Pack } from '@kramahq/contract';
import { useCapabilities, useMe, useRunners } from '@/api/queries';
import { cn } from '@/lib/cn';
import {
  placeableAgents,
  type AgentChoice,
  type RunOn,
  type RunTargetState,
} from '@/lib/placement';
import { isAdmin, runnerKindText, runnerState } from '@/lib/runners';

const EXPLAIN: Record<RunOn, string> = {
  auto: 'Krama picks the right place for each agent: your laptop for agents that sign in with your own subscription, a hosted sandbox for agents that use an organisation key.',
  laptop:
    'Every agent runs on your laptop, with your own sign-ins and files. Your laptop has to be online.',
  hosted:
    'Every agent runs in a Krama sandbox with your organisation’s keys. An agent that signs in with a personal subscription cannot run there.',
};

/**
 * "Run on: Automatic / My laptop / Hosted" for the whole run, with a plain sentence for the choice. Shown when there is a
 * choice to make: a machine is attached, or hosted agents are available. Administrators can open "Choose per agent" to
 * place the orchestrator and each agent on their own; where each one went, and why, is on the run afterwards.
 */
export function RunTarget({
  pack,
  value,
  onChange,
}: {
  pack: Pack | undefined;
  value: RunTargetState;
  onChange: (next: RunTargetState) => void;
}) {
  const me = useMe();
  const runners = useRunners();
  const caps = useCapabilities();
  const hosted = caps.data?.features.placement?.hosted === true;
  const machines = (runners.data?.items ?? []).filter(
    (r) => r.kind === 'client' && r.status === 'active',
  );
  const [open, setOpen] = useState(false);
  if (machines.length === 0 && !hosted) return null;
  const mine = machines.filter((r) => r.ownerId === me.data?.id);
  const admin = isAdmin(me.data);
  const machineId = value.machineId ?? mine[0]?.id;
  const agents = placeableAgents(pack);

  const pick = (runOn: RunOn) =>
    onChange({ ...value, runOn, ...(runOn === 'laptop' ? { machineId } : {}) });
  const options: { id: RunOn; label: string; hint: string }[] = [
    { id: 'auto', label: 'Automatic', hint: 'Recommended' },
    ...(mine.length > 0 ? [{ id: 'laptop' as const, label: 'My laptop', hint: '' }] : []),
    ...(hosted ? [{ id: 'hosted' as const, label: 'Hosted', hint: '' }] : []),
  ];

  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <legend className="mb-1 text-sm font-medium">Run on</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {options.map((o) => (
          <label
            key={o.id}
            className={cn(
              'flex cursor-pointer items-start gap-3 rounded-card border bg-raised p-3',
              value.runOn === o.id ? 'border-ink ring-1 ring-ink' : 'border-line2 hover:bg-hover',
            )}
          >
            <input
              type="radio"
              name="run-on"
              checked={value.runOn === o.id}
              onChange={() => pick(o.id)}
              className="mt-1 accent-[var(--ink)]"
            />
            <span className="text-sm">
              <span className="font-medium">
                {o.label}
                {o.hint ? ` (${o.hint.toLowerCase()})` : ''}
              </span>
            </span>
          </label>
        ))}
      </div>
      <p className="m-0 text-xs text-ink2">{EXPLAIN[value.runOn]}</p>
      {value.runOn === 'laptop' && mine.length > 1 && (
        <label className="flex items-center gap-2 text-sm">
          Which machine
          <select
            aria-label="Which machine"
            value={machineId}
            onChange={(e) => onChange({ ...value, machineId: e.target.value })}
            className="rounded-control border border-line2 bg-raised px-2 py-1"
          >
            {mine.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {runnerState(r) === 'online' ? '' : ' (offline)'}
              </option>
            ))}
          </select>
        </label>
      )}
      {admin && (
        <>
          <ul
            aria-label="Where Automatic can place agents"
            className="m-0 list-none p-0 text-xs text-ink3"
          >
            {hosted && <li>Hosted sandbox · organisation keys only</li>}
            {machines.map((r) => (
              <li key={r.id}>
                {r.name} · {runnerKindText(r, me.data?.id)} ·{' '}
                {runnerState(r) === 'online' ? 'online' : 'offline'}
              </li>
            ))}
          </ul>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="w-fit text-xs text-ink2 underline hover:text-ink"
          >
            {open ? 'Hide per-agent placement' : 'Choose per agent'}
          </button>
          {open && (
            <div
              role="group"
              aria-label="Placement per agent"
              className="flex flex-col gap-1.5 rounded-card border border-line2 bg-panel p-3"
            >
              {agents.map((id) => (
                <label key={id} className="flex items-center justify-between gap-3 text-sm">
                  <span className="font-mono text-xs">{id}</span>
                  <select
                    aria-label={`Where ${id} runs`}
                    value={value.agents[id] ?? 'inherit'}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        agents: { ...value.agents, [id]: e.target.value as AgentChoice },
                      })
                    }
                    className="rounded-control border border-line2 bg-raised px-2 py-1"
                  >
                    <option value="inherit">Same as the run</option>
                    {hosted && <option value="hosted">Hosted</option>}
                    {machines.map((r) => (
                      <option key={r.id} value={`runner:${r.id}`}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <p className="m-0 text-xs text-ink3">
                Agents that call each other directly stay on one runner. Where each agent went, and
                why, is shown on the run.
              </p>
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
