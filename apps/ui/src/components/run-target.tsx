import { useMe, useRunners } from '@/api/queries';
import { cn } from '@/lib/cn';
import { isAdmin, runnerKindText, runnerState } from '@/lib/runners';

/**
 * "Run on: Automatic / My laptop", shown only when the organisation has a machine attached. Automatic is the default and
 * what every run does today. Choosing one machine for a run needs a field on the run the server does not have yet (per-agent
 * placement is M13.5), so that choice is shown but cannot be picked. Administrators also see where Automatic may land.
 */
export function RunTarget() {
  const me = useMe();
  const runners = useRunners();
  const machines = (runners.data?.items ?? []).filter(
    (r) => r.kind === 'client' && r.status === 'active',
  );
  if (machines.length === 0) return null;
  const mine = machines.filter((r) => r.ownerId === me.data?.id);
  const admin = isAdmin(me.data);
  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <legend className="mb-1 text-sm font-medium">Run on</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <label
          className={cn(
            'flex items-start gap-3 rounded-card border border-ink bg-raised p-3 ring-1 ring-ink',
          )}
        >
          <input type="radio" name="run-on" checked readOnly className="mt-1 accent-[var(--ink)]" />
          <span className="text-sm">
            <span className="font-medium">Automatic</span>
            <span className="block text-xs text-ink2">
              Krama picks the right place for each agent.
            </span>
          </span>
        </label>
        {mine.length > 0 && (
          <label className="flex items-start gap-3 rounded-card border border-line2 bg-panel p-3 opacity-70">
            <input type="radio" name="run-on" disabled className="mt-1" />
            <span className="text-sm">
              <span className="font-medium">My laptop</span>
              <span className="block text-xs text-ink3">
                Choosing a machine for one run is coming.
              </span>
            </span>
          </label>
        )}
      </div>
      {admin && (
        <ul
          aria-label="Where Automatic can place agents"
          className="m-0 list-none p-0 text-xs text-ink3"
        >
          {machines.map((r) => (
            <li key={r.id}>
              {r.name} · {runnerKindText(r, me.data?.id)} ·{' '}
              {runnerState(r) === 'online' ? 'online' : 'offline'}
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}
