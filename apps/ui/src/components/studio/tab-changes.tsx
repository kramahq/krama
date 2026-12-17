import { Skeleton } from '@/components/ui/primitives';
import type { StudioTabProps } from './types';

/**
 * The Changes tab (UI-SPEC 5.3): what changed since the last version (`ChangeList`), the saves, and the versions.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function ChangesTab(props: StudioTabProps) {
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
