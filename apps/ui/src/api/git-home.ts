import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { GitHome, GitHomeRepository, SetGitHomeRepository } from '@kramahq/contract';
import { api } from './client';

// ---- The git home: the repositories what is made here is kept in ----------------------------------------------------

export const gitHomeKeys = { all: ['git-home'] as const };

/**
 * The organisation's repositories, each with whether what was committed reached its remote. Anyone who authors may
 * read it; a viewer gets a refusal, which reads as "no git home" (`enabled: false` keeps it from being asked at all).
 */
export const useGitHome = (enabled = true) =>
  useQuery({
    queryKey: gitHomeKeys.all,
    queryFn: async () => (await api.api.getGitHome({})) as GitHome,
    enabled,
    staleTime: 15_000,
  });

/** What a change to the git home also changes: the packs' own summaries and the agent catalogue. */
const refresh = (qc: ReturnType<typeof useQueryClient>) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: gitHomeKeys.all }),
    qc.invalidateQueries({ queryKey: ['studio'] }),
    qc.invalidateQueries({ queryKey: ['agent-catalogue'] }),
  ]);

export function useSetGitHomeRepository() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { name: string; body: SetGitHomeRepository }) =>
      (await api.api.setGitHomeRepository({
        params: { name: v.name },
        body: v.body,
      })) as GitHomeRepository,
    onSettled: () => refresh(qc),
  });
}

export function useRemoveGitHomeRepository() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      await api.api.removeGitHomeRepository({ params: { name } });
    },
    onSettled: () => refresh(qc),
  });
}

/** Push what was committed. A push that fails is an answer (`push.state` is `push_failed`), not an error. */
export function usePushGitHomeRepository() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) =>
      (await api.api.pushGitHomeRepository({ params: { name } })) as GitHomeRepository,
    onSettled: () => refresh(qc),
  });
}
