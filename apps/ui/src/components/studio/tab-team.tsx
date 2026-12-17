import { Skeleton } from '@/components/ui/primitives';
import type { StudioTabProps } from './types';

/**
 * The Team tab (UI-SPEC 5.1): "At a glance" and the `TeamTree` in edit mode, with the connection and add agent dialogs.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function TeamTab(props: StudioTabProps) {
  // Not built yet: the shape of what comes, so the workspace can be laid out around it.
  void props;
  return (
    <div className="flex flex-col gap-3" aria-busy="true">
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-24 rounded-card" />
      <Skeleton className="h-24 rounded-card" />
    </div>
  );
}
