import type { Run } from '@kramahq/contract';
import { useMe } from '@/api/queries';
import { whereText } from '@/lib/placement';
import { isAdmin } from '@/lib/runners';

/**
 * Where each agent of the run runs (ADR-0035). Everyone sees one line per agent: its name and the machine or sandbox it is
 * on, with a sentence for why. Administrators can open each line for what was asked, every place that was looked at and
 * what was said about it.
 */
export function RunPlacement({ run }: { run: Run }) {
  const me = useMe();
  const admin = isAdmin(me.data);
  const agents = Object.values(run.placement?.agents ?? {});
  if (agents.length === 0) return null;
  return (
    <section aria-label="Where agents run" className="mt-3 max-w-3xl">
      <h2 className="m-0 mb-1.5 text-[11px] font-normal tracking-wide text-ink3 uppercase">
        Where agents run
      </h2>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
        {agents.map((a) => (
          <li key={a.agentId}>
            <div className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-mono text-xs">{a.agentId}</span>
              <span className="text-ink2">{whereText(a)}</span>
            </div>
            <p className="m-0 text-xs text-ink3">{a.reason}</p>
            {admin && (
              <details className="mt-0.5 text-xs text-ink3">
                <summary className="cursor-pointer">Details for {a.agentId}</summary>
                <dl className="m-0 mt-1 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5">
                  <dt>Asked for</dt>
                  <dd className="m-0">{JSON.stringify(a.requested)}</dd>
                  {a.where.type === 'runner' && (
                    <>
                      <dt>Runner</dt>
                      <dd className="m-0 font-mono">{a.where.runnerId}</dd>
                    </>
                  )}
                  {a.mode && (
                    <>
                      <dt>Signs in with</dt>
                      <dd className="m-0">{a.mode}</dd>
                    </>
                  )}
                  <dt>Considered</dt>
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
                      <dt>Warnings</dt>
                      <dd className="m-0">{a.warnings.join(' ')}</dd>
                    </>
                  )}
                </dl>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
