import type { Decision } from '@kramahq/contract';

/** The approval the platform itself asks for when every phase of a run is done. */
export const isFinalApproval = (d: Decision): boolean =>
  d.kind === 'approval' && d.title === 'Final approval';

/** Open questions in the order to answer them: the final approval last, because it ends the run. */
export const inAnswerOrder = (open: readonly Decision[]): Decision[] => [
  ...open.filter((d) => !isFinalApproval(d)),
  ...open.filter(isFinalApproval),
];
