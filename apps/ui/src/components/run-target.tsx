import { useId, useState } from 'react';
import type { Pack } from '@kramahq/contract';
import { useCapabilities, useMe, useRunners } from '@/api/queries';
import {
  placeableAgents,
  type AgentChoice,
  type RunOn,
  type RunTargetState,
} from '@/lib/placement';
import { isAdmin } from '@/lib/roles';
import { runnerKindText, runnerState } from '@/lib/runners';
import { Button, Field } from './ui/primitives';

const EXPLAIN: Record<RunOn, string> = {
  auto: 'Krama picks the right place for each agent: your own machine for agents that sign in with your own subscription, a hosted sandbox for agents that use an organisation key.',
  laptop:
    'Every agent runs on your machine, with your own sign-ins and files. Your machine has to be online.',
  hosted:
    'Every agent runs in a Krama sandbox with your organisation’s keys. An agent that signs in with a personal subscription cannot run there.',
};

// The same card as the pack choice on the form: the whole card is the target, the chosen one has an ink edge.
const radioCard =
  'flex cursor-pointer items-start gap-3 rounded-control border border-line2 bg-raised p-3 transition-colors duration-150 hover:bg-hover has-[:checked]:border-ink has-[:checked]:bg-hover';

/**
 * "Run on: Automatic / My machine / Hosted" for the whole run, with a plain sentence for the choice. Shown when there is a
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
  const id = useId();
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
  const admin = isAdmin(me.data?.roles);
  const machineId = value.machineId ?? mine[0]?.id;
  const agents = placeableAgents(pack);

  const pick = (runOn: RunOn) =>
    onChange({ ...value, runOn, ...(runOn === 'laptop' ? { machineId } : {}) });
  const options: { id: RunOn; label: string; hint: string }[] = [
    { id: 'auto', label: 'Automatic', hint: 'Recommended' },
    ...(mine.length > 0 ? [{ id: 'laptop' as const, label: 'My machine', hint: '' }] : []),
    ...(hosted ? [{ id: 'hosted' as const, label: 'Hosted', hint: '' }] : []),
  ];

  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="label mb-2 p-0">Run on</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {options.map((o) => (
          <label key={o.id} className={radioCard}>
            <input
              type="radio"
              name="run-on"
              checked={value.runOn === o.id}
              onChange={() => pick(o.id)}
              className="mt-0.5"
            />
            <span className="text-sm font-medium">
              {o.label}
              {o.hint ? ` (${o.hint.toLowerCase()})` : ''}
            </span>
          </label>
        ))}
      </div>
      <p className="m-0 text-[13px] text-ink2">{EXPLAIN[value.runOn]}</p>
      {value.runOn === 'laptop' && mine.length > 1 && (
        <Field label="Which machine" htmlFor={`${id}-machine`}>
          <select
            id={`${id}-machine`}
            value={machineId}
            onChange={(e) => onChange({ ...value, machineId: e.target.value })}
            className="w-full sm:w-72"
          >
            {mine.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {runnerState(r) === 'online' ? '' : ' (offline)'}
              </option>
            ))}
          </select>
        </Field>
      )}
      {admin && (
        <div className="flex flex-col items-start gap-2">
          {/* The middle dots here are a fixed format the tests read; this list is administrator detail. */}
          <ul
            aria-label="Where Automatic can place agents"
            className="m-0 flex list-none flex-col gap-0.5 p-0 text-[13px] text-ink2"
          >
            {hosted && <li>Hosted sandbox · organisation keys only</li>}
            {machines.map((r) => (
              <li key={r.id}>
                {r.name} · {runnerKindText(r, me.data?.id)} ·{' '}
                {runnerState(r) === 'online' ? 'online' : 'offline'}
              </li>
            ))}
          </ul>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="-ml-3"
          >
            {open ? 'Hide per-agent placement' : 'Choose per agent'}
          </Button>
          {open && (
            <div
              role="group"
              aria-label="Placement per agent"
              className="flex w-full flex-col gap-3 border-t border-line pt-3"
            >
              <div className="grid gap-2 sm:grid-cols-2">
                {agents.map((agent) => (
                  <label key={agent} className="flex min-w-0 flex-col gap-1">
                    <span className="measured truncate text-xs text-ink2">{agent}</span>
                    <select
                      aria-label={`Where ${agent} runs`}
                      value={value.agents[agent] ?? 'inherit'}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          agents: { ...value.agents, [agent]: e.target.value as AgentChoice },
                        })
                      }
                      className="w-full"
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
              </div>
              <p className="m-0 text-[13px] text-ink3">
                Agents that call each other directly stay on one runner. Where each agent went, and
                why, is shown on the run.
              </p>
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
