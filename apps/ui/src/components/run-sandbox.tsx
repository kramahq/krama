import type { Run } from '@kramahq/contract';
import { useMe } from '@/api/queries';
import { isAdmin } from '@/lib/runners';

/**
 * Whether the run's agents were sandboxed. Everyone reads one sentence; administrators can open what each agent got and
 * why. Nothing is shown until an agent has started.
 */
export function RunSandboxInfo({ run }: { run: Run }) {
  const me = useMe();
  const agents = Object.entries(run.sandbox?.agents ?? {});
  if (agents.length === 0) return null;
  const free = agents.filter(([, a]) => !a.enabled).length;
  return (
    <section aria-label="Sandbox" className="mt-3 max-w-3xl">
      <h2 className="m-0 mb-1.5 text-[11px] font-normal tracking-wide text-ink3 uppercase">
        Sandbox
      </h2>
      <p className="m-0 text-sm text-ink2">
        {free === 0
          ? 'The agents of this run are sandboxed: they can change files only in the run’s folder.'
          : free === agents.length
            ? 'The agents of this run are not sandboxed by Krama.'
            : 'Some agents of this run are sandboxed and some are not.'}
      </p>
      {isAdmin(me.data) && (
        <details className="mt-0.5 text-xs text-ink3">
          <summary className="cursor-pointer">Details per agent</summary>
          <dl className="m-0 mt-1 space-y-1">
            {agents.map(([key, a]) => (
              <div key={key}>
                <dt>
                  <span className="font-mono">{key}</span>:{' '}
                  {a.enabled ? 'sandboxed' : 'not sandboxed'}
                </dt>
                <dd className="m-0">{a.reason}</dd>
              </div>
            ))}
          </dl>
          {run.sandbox && (
            <p className="m-0 mt-1">
              The pack’s setting when this run started:{' '}
              {run.sandbox.setting === 'auto' ? 'automatic' : run.sandbox.setting}.
            </p>
          )}
        </details>
      )}
    </section>
  );
}
