import type { StudioDocument, StudioOptions, StudioPack } from '@kramahq/contract';
import type { StudioChanges } from '@/api/studio';

/**
 * What every tab of the pack workspace is given. The workspace loads all of it before it shows a tab, so a tab never
 * waits for these; anything else a tab needs (the diff, the history, the trials) it loads itself.
 */
export interface StudioTabProps {
  /** The pack's name (its address in the Studio). */
  name: string;
  /** Where the pack stands: state, versions, what waits to be allowed. */
  pack: StudioPack;
  /** The draft: outline, issues, the pack file. Replaced in the cache by the one each change returns. */
  document: StudioDocument;
  /** What there is to choose from here, and what the person may do. */
  options: StudioOptions;
  /** The pack's change queue (`useStudioChanges(name)`), mounted once by the workspace. */
  changes: StudioChanges;
}

/** The workspace's tabs, as they are written in the address (`?tab=`). */
export type StudioTab = 'team' | 'work' | 'changes' | 'check';
export const STUDIO_TABS: readonly StudioTab[] = ['team', 'work', 'changes', 'check'];

/** The tabs of a pack read without being able to change it (`/studio/view/$packId?tab=`). */
export type StudioViewTab = 'team' | 'work' | 'file';
export const STUDIO_VIEW_TABS: readonly StudioViewTab[] = ['team', 'work', 'file'];
