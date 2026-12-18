import type { StudioOutline } from '@kramahq/contract';
import type { ReactNode } from 'react';
import { Dialog } from '@/components/ui/overlay';
import { Badge, Button, Fact, RoleChip } from '@/components/ui/primitives';
import { agentOf, roleOf } from '@/lib/studio';

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="label m-0">{title}</h3>
      {children}
    </section>
  );
}

const none = <p className="m-0 text-[13px] text-ink3">None</p>;

/**
 * One agent of a pack read without changing it: what it does, what it runs on, its instructions, what it is given, and
 * who it calls. Opened from a card of the read-only team.
 */
export function AgentDetailsDialog({
  outline,
  agentId,
  onClose,
}: {
  outline: StudioOutline;
  /** The agent shown; undefined closes the dialog. */
  agentId: string | undefined;
  onClose: () => void;
}) {
  const agent = agentOf(outline, agentId);
  const instructions = agent?.instructions?.text ?? agent?.playbookText;
  return (
    <Dialog
      open={!!agent}
      onClose={onClose}
      title={agent ? agent.role || agent.id : ''}
      width="lg"
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {agent && (
        <div className="flex flex-col gap-5 pb-2 text-ink">
          <div className="flex flex-wrap items-center gap-2">
            <RoleChip role={agent.id} />
            {agent.lead && <Badge tone="warn">Lead</Badge>}
            {agent.kind === 'git' && <Badge>From git</Badge>}
            {agent.kind === 'external' && <Badge>Run by someone else</Badge>}
          </div>
          {agent.description && <p className="m-0 text-sm text-ink2">{agent.description}</p>}
          <dl className="m-0 grid grid-cols-2 gap-3">
            <Fact label="Runs on" wrap>
              {agent.kind === 'external' ? 'Someone else' : (agent.backend?.label ?? 'Not set')}
            </Fact>
            <Fact label="Model" wrap>
              {agent.model ? (
                <span className="measured break-all">{agent.model}</span>
              ) : (
                <span className="text-ink3">Its default</span>
              )}
            </Fact>
          </dl>
          <Block title="Instructions">
            {instructions ? (
              <pre className="scroll-thin m-0 max-h-72 overflow-auto rounded-control border border-line bg-panel p-3 font-sans text-[13px] leading-5 break-words whitespace-pre-wrap text-ink">
                {instructions}
              </pre>
            ) : agent.playbook ? (
              <p className="m-0 text-[13px] text-ink2">
                Kept in <span className="measured break-all">{agent.playbook}</span>, which is not
                loaded here.
              </p>
            ) : agent.kind === 'git' ? (
              <p className="m-0 text-[13px] text-ink2">Set in its git repository.</p>
            ) : agent.kind === 'external' ? (
              <p className="m-0 text-[13px] text-ink2">Someone else runs it, so they are theirs.</p>
            ) : (
              none
            )}
            {agent.instructions?.text && agent.playbook && (
              <p className="m-0 text-[13px] text-ink3">
                It also reads <span className="measured break-all">{agent.playbook}</span>.
              </p>
            )}
          </Block>
          <Block title="Who it calls">
            {agent.calls.length === 0 ? (
              <p className="m-0 text-[13px] text-ink3">Nobody</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {agent.calls.map((c) => (
                  <li key={c.agent} className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium">{roleOf(outline, c.agent)}</span>
                    <span className="text-[13px] break-words text-ink2">
                      {c.hint?.trim() ? `When: ${c.hint}` : 'No guidance yet'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          <Block title="Tools">
            {agent.tools.length === 0 ? (
              none
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
                {agent.tools.map((t) => (
                  <li key={t.name} className="flex flex-wrap gap-x-2">
                    <span className="measured">{t.name}</span>
                    <span className="min-w-0 break-all text-ink2">
                      {t.runs === 'remote' ? 'Reaches ' : 'Runs '}
                      <span className="measured">{t.target}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          <Block title="Skills">
            {agent.skills.length === 0 ? (
              none
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
                {agent.skills.map((s) => (
                  <li key={s.path} className="flex flex-wrap gap-x-2">
                    <span>{s.name}</span>
                    <span className="measured min-w-0 break-all text-ink3">{s.path}</span>
                  </li>
                ))}
              </ul>
            )}
          </Block>
          <Block title="Secrets">
            {agent.secrets.length === 0 ? (
              none
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
                {agent.secrets.map((s) => (
                  <li key={s.variable} className="measured break-all">
                    {s.variable} is given the secret {s.secret}
                  </li>
                ))}
              </ul>
            )}
          </Block>
          {(agent.source || agent.external) && (
            <Block title="Where it comes from">
              <p className="measured m-0 text-[13px] break-all">
                {agent.source ?? agent.external?.agentCardUrl}
              </p>
            </Block>
          )}
        </div>
      )}
    </Dialog>
  );
}
