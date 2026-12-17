import type { StudioDocument } from '@kramahq/contract';
import type { StudioChanges } from '@/api/studio';
import { Dialog } from '@/components/ui/overlay';
import { Skeleton } from '@/components/ui/primitives';
import { roleOf } from '@/lib/studio';

export interface ConnectionDialogProps {
  open: boolean;
  onClose: () => void;
  /** The draft: the roles to name, the current hint, and who could call `agent` without a loop. */
  document: StudioDocument;
  /** The pack's change queue; the dialog awaits `send` to show the server's errors. */
  changes: StudioChanges;
  /** The agent that is called. */
  agent: string;
  /**
   * The agent that calls it: the connection is edited (its hint, or stopping it). Absent: "add" mode, where the person
   * chooses who calls `agent` ("Choose who calls it", "Let another agent call it").
   */
  caller?: string;
}

/** "When should <caller> call <agent>?" (UI-SPEC 5.1.1), and the same dialog in "add" mode. */
export function ConnectionDialog({
  open,
  onClose,
  document,
  agent,
  caller,
  ...rest
}: ConnectionDialogProps) {
  void rest;
  const title = caller
    ? `When should ${roleOf(document.outline, caller)} call ${roleOf(document.outline, agent)}?`
    : `Who should call ${roleOf(document.outline, agent)}?`;
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <div className="flex flex-col gap-2 pb-2" aria-busy="true">
        <Skeleton className="h-24 rounded-control" />
      </div>
    </Dialog>
  );
}
