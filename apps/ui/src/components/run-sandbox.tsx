import type { Run } from '@kramahq/contract';
import { useMe } from '@/api/queries';
import { isAdmin } from '@/lib/roles';
import { Disclosure } from './ui/primitives';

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
    <section aria-label="Sandbox" className="flex flex-col gap-2">
      <h2 className="label m-0">Sandbox</h2>
      <p className="m-0 text-sm text-ink2">
        {free === 0
          ? 'The agents of this run are sandboxed: they can change files only in the run’s folder.'
          : free === agents.length
            ? 'The agents of this run are not sandboxed by Krama.'
            : 'Some agents of this run are sandboxed and some are not.'}
      </p>
      {isAdmin(me.data?.roles) && (
        <Disclosure title="Details per agent">
          <div className="flex flex-col gap-2 text-[13px] text-ink2">
            <dl className="m-0 flex flex-col gap-2">
              {agents.map(([key, a]) => (
                <div key={key}>
                  <dt>
                    <span className="measured">{key}</span>:{' '}
                    {a.enabled ? 'sandboxed' : 'not sandboxed'}
                  </dt>
                  <dd className="m-0 text-ink3">{a.reason}</dd>
                </div>
              ))}
            </dl>
            {run.sandbox && (
              <p className="m-0">
                The pack’s setting when this run started:{' '}
                {run.sandbox.setting === 'auto' ? 'automatic' : run.sandbox.setting}.
              </p>
            )}
          </div>
        </Disclosure>
      )}
    </section>
  );
}
