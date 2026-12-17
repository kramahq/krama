import type { StudioOptions, StudioPack } from '@kramahq/contract';
import { Dialog } from '@/components/ui/overlay';
import { Skeleton } from '@/components/ui/primitives';

export interface PushDialogProps {
  open: boolean;
  onClose: () => void;
  /** The pack's name. */
  name: string;
  /** Its state (`new` cannot be pushed) and where it was pushed before (`remote.url`). */
  pack: StudioPack;
  /** `may.publish`: without it the menu does not offer this dialog at all. */
  options: StudioOptions;
}

/** "Push to a git remote" (UI-SPEC 5.5): sends the published versions to a git repository. */
export function PushDialog({ open, onClose, ...rest }: PushDialogProps) {
  void rest;
  return (
    <Dialog open={open} onClose={onClose} title="Push to a git remote">
      <div className="flex flex-col gap-3 pb-2" aria-busy="true">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    </Dialog>
  );
}
