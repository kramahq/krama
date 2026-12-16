import type { PolicyFile } from '@kramahq/runner-core';
import type { PolicyAnswers } from './questions.js';

/**
 * The three answers of `connect` and the policy file of M13.3c (`runner.yaml`). The file has many more settings (backends,
 * MCP servers, trusted sources, uploads): they are kept as they are, and only these three are changed.
 */
export function toAnswers(p: PolicyFile, home: string): PolicyAnswers | undefined {
  // A policy that was never written has no folders: nothing to offer as the person's earlier answer.
  if (!p.workspaceRoots)
    return {
      acceptUnattended: p.acceptUnattended,
      workspaceRoots: [home],
      keepAwake: p.keepAwake !== 'never',
    };
  return {
    acceptUnattended: p.acceptUnattended,
    workspaceRoots: p.workspaceRoots,
    keepAwake: p.keepAwake !== 'never',
  };
}

export function toPolicy(current: PolicyFile, a: PolicyAnswers): PolicyFile {
  return {
    ...current,
    acceptUnattended: a.acceptUnattended,
    workspaceRoots: a.workspaceRoots,
    // `always` stays `always` when the person still wants the machine awake.
    keepAwake: a.keepAwake
      ? current.keepAwake === 'never'
        ? 'while-running'
        : current.keepAwake
      : 'never',
  };
}
