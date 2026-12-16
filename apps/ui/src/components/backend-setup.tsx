import type { Pack } from '@kramahq/contract';
import { useAgentDefinitions, useBackends } from '@/api/queries';
import { agentSetup } from '@/lib/agent-setup';
import { Disclosure } from './ui/primitives';

/**
 * What the server machine needs installed for this pack's agents. Administrator detail, so it sits closed.
 * Descriptor data is configuration. It must not be shown as an installation or authentication check.
 */
export function BackendSetup({ pack }: { pack: Pack }) {
  const backends = useBackends();
  const definitions = useAgentDefinitions();
  const required = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const agent = pack.agents?.[id];
    const setup = agentSetup(agent, backends.data?.items ?? [], definitions.data?.items ?? []);
    if (setup.backend) required.add(setup.backend);
    agent?.subAgents?.forEach((child) => visit(child.agent));
  };
  if (pack.orchestrator) visit(pack.orchestrator);
  const labels = [...required].map(
    (id) => backends.data?.items.find((b) => b.id === id)?.label ?? id,
  );
  return (
    <Disclosure title="Backend setup" summary={labels.join(', ') || undefined}>
      <div className="flex flex-col gap-3">
        <p className="m-0 text-[13px] text-ink2">
          Install wrappers on the server machine. Installation and sign-in have not been checked
          here.
        </p>
        {required.size > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {[...required].map((id) => {
              const backend = backends.data?.items.find((b) => b.id === id);
              return (
                <li key={id} className="flex min-w-0 flex-col gap-1 text-[13px] text-ink2">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-ink">{backend?.label ?? id}</span>
                    {backend?.package.minVersion && (
                      <span className="measured text-xs text-ink3">
                        {backend.package.minVersion}
                      </span>
                    )}
                  </div>
                  {backend?.package.install && (
                    <code className="measured block overflow-x-auto rounded-control bg-sunk p-2 text-[13px] whitespace-pre text-ink2">
                      {backend.package.install}
                    </code>
                  )}
                  {backend?.providerKey === 'codex' && (
                    <p className="m-0">Existing Codex subscription login can be used.</p>
                  )}
                  {backend?.providerKey === 'copilot' && (
                    <p className="m-0">Existing GitHub Copilot authentication can be used.</p>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="m-0 text-[13px] text-ink3">
            Backend requirements will be resolved from this pack’s agent sources
          </p>
        )}
      </div>
    </Disclosure>
  );
}
