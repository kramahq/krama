import { Skeleton } from '@/components/ui/primitives';
import type { StudioTabProps } from './types';

/**
 * The "How it works" tab (UI-SPEC 5.2): the order of work, where a person is asked, and what is asked at the start.
 * Props: `StudioTabProps` (`{ name, pack, document, options, changes }`), given by the workspace once all of it has loaded.
 */
export function WorkTab(props: StudioTabProps) {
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
