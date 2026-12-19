import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  EditGitHomeAgent,
  GitHome,
  GitHomeAgent,
  GitHomeAgentChangeResult,
  GitHomeAgentUpdateResult,
  GitHomeContents,
  GitHomeRepository,
  GitHomeWrite,
  SetGitHomeRepository,
  UpdateGitHomeAgentUses,
} from '@kramahq/contract';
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

// ---- What a repository holds, and the agents kept in it -------------------------------------------------------------

/** What a repository of the git home holds (its agents and its packs). Ask only once somebody opens the list. */
export const useGitHomeContents = (repository: string, enabled = true) =>
  useQuery({
    queryKey: [...gitHomeKeys.all, 'contents', repository] as const,
    queryFn: async () =>
      (await api.api.getGitHomeContents({ params: { name: repository } })) as GitHomeContents,
    enabled,
  });

/** An agent kept in the git home, by its id in the agent catalogue. `enabled: false` until it is known to be one. */
export const useGitHomeAgent = (id: string, enabled = true) =>
  useQuery({
    queryKey: [...gitHomeKeys.all, 'agent', id] as const,
    queryFn: async () => (await api.api.getGitHomeAgent({ params: { id } })) as GitHomeAgent,
    enabled,
    retry: false,
  });

/** Take a pack out of the repository as a new commit. A 409 says which installed pack still uses it. */
export function useRemoveGitHomePack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { repository: string; pack: string }) =>
      (await api.api.removeGitHomePack({
        params: { name: v.repository, pack: v.pack },
      })) as GitHomeWrite,
    onSettled: () => refresh(qc),
  });
}

/** Change an agent of the git home. With `preview` nothing is written, so nothing is refreshed. */
export function useEditGitHomeAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; body: EditGitHomeAgent }) =>
      (await api.api.editGitHomeAgent({
        params: { id: v.id },
        body: v.body,
      })) as GitHomeAgentChangeResult,
    onSettled: (_r, _e, v) => (v.body.preview ? undefined : refresh(qc)),
  });
}

/** Move the Studio packs that pin an older commit of the agent to the newest. `preview` moves nothing. */
export function useUpdateGitHomeAgentUses() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; body: UpdateGitHomeAgentUses }) =>
      (await api.api.updateGitHomeAgentUses({
        params: { id: v.id },
        body: v.body,
      })) as GitHomeAgentUpdateResult,
    onSettled: (_r, _e, v) => (v.body.preview ? undefined : refresh(qc)),
  });
}

/** Take an agent out of the git home as a new commit. A 409 says who still uses it. */
export function useRemoveGitHomeAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      (await api.api.removeGitHomeAgent({ params: { id } })) as GitHomeWrite,
    onSettled: () => refresh(qc),
  });
}
