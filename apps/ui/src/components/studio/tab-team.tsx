import { Link, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { TeamMap } from '@/components/team-map';
import { Button, LinkButton } from '@/components/ui/primitives';
import { agentOf, roleOf } from '@/lib/studio';
import { teamOfOutline, type MapNode } from '@/lib/team-map';
import { AddAgentDialog } from './add-agent-dialog';
import { ConnectionDialog } from './connection-dialog';
import { TeamFacts } from './team-facts';
import type { StudioTabProps } from './types';

/**
 * The Team tab: the team as a picture that can be changed. An agent is edited from its detail, one is added with the "+"
 * of the agent that will call it, and one line under the picture says when the team asks a person.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function TeamTab({ name, document, options, changes }: StudioTabProps) {
  const navigate = useNavigate();
  // Which dialog is open, and for which agents.
  const [hint, setHint] = useState<{ caller: string; agent: string }>();
  const [adding, setAdding] = useState<string>();
  const [choosing, setChoosing] = useState<string>();
  const outline = document.outline;
  const agents = useMemo(() => teamOfOutline(outline, document.issues), [outline, document.issues]);
  const actions = (agent: MapNode) => {
    const inTeam = !!agentOf(outline, agent.id);
    return (
      <>
        {inTeam && (
          <LinkButton size="sm">
            <Link to="/studio/p/$name/agent/$agentId" params={{ name, agentId: agent.id }}>
              Edit agent
            </Link>
          </LinkButton>
        )}
        {agent.callers.map((c) => (
          <Button
            key={c.id}
            size="sm"
            variant="ghost"
            onClick={() => setHint({ caller: c.id, agent: agent.id })}
          >
            {agent.callers.length > 1
              ? `Edit when ${roleOf(outline, c.id)} calls it`
              : 'Edit when it is called'}
          </Button>
        ))}
        {!agent.lead && agent.callers.length === 0 && (
          <Button size="sm" onClick={() => setChoosing(agent.id)}>
            Choose who calls it
          </Button>
        )}
      </>
    );
  };
  return (
    <>
      <div className="panel flex flex-col gap-4 p-4 md:p-6">
        {agents.length > 0 ? (
          <TeamMap agents={agents} onAdd={setAdding} actions={actions} />
        ) : (
          <p className="m-0 text-sm text-ink3">This pack has no agents yet</p>
        )}
        <TeamFacts
          outline={outline}
          onShowWork={() =>
            void navigate({
              to: '/studio/p/$name',
              params: { name },
              search: { tab: 'work' },
              replace: true,
            })
          }
        />
      </div>
      <ConnectionDialog
        open={!!hint}
        onClose={() => setHint(undefined)}
        document={document}
        changes={changes}
        agent={hint?.agent ?? ''}
        {...(hint ? { caller: hint.caller } : {})}
      />
      <ConnectionDialog
        open={!!choosing}
        onClose={() => setChoosing(undefined)}
        document={document}
        changes={changes}
        agent={choosing ?? ''}
      />
      <AddAgentDialog
        open={!!adding}
        onClose={() => setAdding(undefined)}
        name={name}
        document={document}
        options={options}
        changes={changes}
        caller={adding ?? ''}
      />
    </>
  );
}
