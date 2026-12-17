import type { StudioDocument, StudioOptions } from '@kramahq/contract';
import type { StudioChanges } from '@/api/studio';
import { Dialog } from '@/components/ui/overlay';
import { Skeleton } from '@/components/ui/primitives';
import { roleOf } from '@/lib/studio';

export interface AddAgentDialogProps {
  open: boolean;
  onClose: () => void;
  /** The pack's name: a new agent's page is `/studio/p/$name/agent/$id`. */
  name: string;
  /** The draft: who is on the team, so "an agent already on this team" offers only those that make no loop. */
  document: StudioDocument;
  /** `pool` and `secrets` for the other choices. */
  options: StudioOptions;
  /** The pack's change queue; the dialog awaits `send` to show the server's errors. */
  changes: StudioChanges;
  /** The agent that will call the new one. */
  caller: string;
}

/** "Add an agent <caller> can call" (UI-SPEC 5.1.2). */
export function AddAgentDialog({ open, onClose, document, caller, ...rest }: AddAgentDialogProps) {
  void rest;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Add an agent ${roleOf(document.outline, caller)} can call`}
    >
      <div className="flex flex-col gap-2 pb-2" aria-busy="true">
        <Skeleton className="h-14 rounded-control" />
        <Skeleton className="h-14 rounded-control" />
      </div>
    </Dialog>
  );
}
