import type { Run } from '@kramahq/contract';
import { useMe } from '@/api/queries';
import { whereText } from '@/lib/placement';
import { isAdmin } from '@/lib/roles';
import { Disclosure } from './ui/primitives';

/**
 * Where each agent of the run runs (ADR-0035). Everyone sees one line per agent: its name and the machine or sandbox it is
 * on, with a sentence for why. Administrators can open each line for what was asked, every place that was looked at and
 * what was said about it.
 */
export function RunPlacement({ run }: { run: Run }) {
  const me = useMe();
  const admin = isAdmin(me.data?.roles);
  const agents = Object.values(run.placement?.agents ?? {});
  if (agents.length === 0) return null;
  return (
    <section aria-label="Where agents run" className="flex flex-col gap-2">
      <h2 className="label m-0">Where agents run</h2>
      <ul className="m-0 flex list-none flex-col gap-3 p-0 text-sm">
        {agents.map((a) => (
          <li key={a.agentId} className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <span className="measured text-[13px]">{a.agentId}</span>
              <span className="text-ink2">{whereText(a)}</span>
            </div>
            <p className="m-0 text-[13px] text-ink3">{a.reason}</p>
            {admin && (
              <Disclosure title={`Details for ${a.agentId}`}>
                <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px] text-ink2">
                  <dt className="text-ink3">Asked for</dt>
                  <dd className="measured m-0 break-all">{JSON.stringify(a.requested)}</dd>
                  {a.where.type === 'runner' && (
                    <>
                      <dt className="text-ink3">Runner</dt>
                      <dd className="measured m-0">{a.where.runnerId}</dd>
                    </>
                  )}
                  {a.mode && (
                    <>
                      <dt className="text-ink3">Signs in with</dt>
                      <dd className="m-0">{a.mode}</dd>
                    </>
                  )}
                  <dt className="text-ink3">Considered</dt>
                  <dd className="m-0">
                    <ul className="m-0 list-none p-0">
                      {a.considered.map((c) => (
                        <li key={c.place}>
                          {c.place}: {c.ok ? 'could run it' : c.why}
                        </li>
                      ))}
                    </ul>
                  </dd>
                  {a.warnings.length > 0 && (
                    <>
                      <dt className="text-ink3">Warnings</dt>
                      <dd className="m-0">{a.warnings.join(' ')}</dd>
                    </>
                  )}
                </dl>
              </Disclosure>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
