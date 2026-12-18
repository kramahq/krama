import type { GitHomePush } from '@kramahq/contract';

export interface GitHomePushLineProps {
  /** The state of the repository's push, as the server gave it. */
  push: GitHomePush;
  /** The repository's name in the settings, for the retry and for words. */
  repository: string;
  /**
   * Show a button that pushes again when there is something to push. The component calls the push itself
   * (`usePushGitHomeRepository`) and shows the state it gets back.
   */
  retry?: boolean;
  /** One line (inside a dialog or a row) or a line with the reason beneath it (a page). Default `full`. */
  size?: 'compact' | 'full';
}

/** Whether what was committed to a repository of the git home reached its remote. A placeholder until it is built. */
export function GitHomePushLine({ push }: GitHomePushLineProps) {
  return <span>{push.state}</span>;
}
