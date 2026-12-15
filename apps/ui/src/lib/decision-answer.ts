import type { Decision, DecisionOption, ResolveDecision } from '@kramahq/contract';

/**
 * The answer to send for an option and the note typed with it. Shared by the Inbox and the Live view, so a decision is
 * answered the same way wherever it is answered.
 */
export function answerBody(d: Decision, option: DecisionOption, note: string): ResolveDecision {
  return {
    optionId: option.id,
    ...(note.trim() ? { input: note.trim() } : {}),
    ...(d.kind === 'access' && option.id.includes('project') ? { scope: 'project' as const } : {}),
    ...(d.kind === 'access' && option.id.includes('once') ? { scope: 'once' as const } : {}),
  };
}
