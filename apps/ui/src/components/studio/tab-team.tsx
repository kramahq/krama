import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { AddAgentDialog } from './add-agent-dialog';
import { AtAGlance } from './at-a-glance';
import { ConnectionDialog } from './connection-dialog';
import { TeamTree } from './team-tree';
import type { StudioTabProps } from './types';

/**
 * The Team tab (UI-SPEC 5.1): "At a glance" and the `TeamTree` in edit mode, with the connection and add agent dialogs.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function TeamTab({ name, document, options, changes }: StudioTabProps) {
  const navigate = useNavigate();
  // Which dialog is open, and for which agents.
  const [hint, setHint] = useState<{ caller: string; agent: string }>();
  const [adding, setAdding] = useState<string>();
  const [choosing, setChoosing] = useState<string>();
  const outline = document.outline;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start lg:gap-8">
      <AtAGlance
        outline={outline}
        onShowStops={() =>
          void navigate({
            to: '/studio/p/$name',
            params: { name },
            search: { tab: 'work' },
            replace: true,
          })
        }
        className="lg:sticky lg:top-6 lg:order-2"
      />
      <div className="min-w-0 lg:order-1">
        <TeamTree
          mode="edit"
          name={name}
          outline={outline}
          issues={document.issues}
          onEditHint={(caller, agent) => setHint({ caller, agent })}
          onAddAgent={setAdding}
          onChooseCaller={setChoosing}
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
    </div>
  );
}
