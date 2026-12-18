import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CatalogueAgent,
  CatalogueAgentDetail,
  ToolStatus,
  UpdateCatalogueAgent,
} from '@kramahq/contract';
import { api } from './client';

// ---- The agent catalogue: the agents a team here may be given, found by what they do --------------------------------

/** All under `agent-catalogue`, so one invalidation refreshes the list, a search and an agent's page. */
export const agentCatalogueKeys = {
  all: ['agent-catalogue'] as const,
  list: (q: CatalogueAgentQuery) => ['agent-catalogue', 'list', q] as const,
  one: (id: string) => ['agent-catalogue', 'one', id] as const,
};

export interface CatalogueAgentQuery {
  q?: string;
  status?: ToolStatus;
  kind?: CatalogueAgent['kind'];
}

export interface CatalogueAgentList {
  items: CatalogueAgent[];
  total?: number;
  /** Said in plain words when nothing fits a search. */
  note?: string;
}

export const useCatalogueAgents = (q: CatalogueAgentQuery = {}) =>
  useQuery({
    queryKey: agentCatalogueKeys.list(q),
    queryFn: async () =>
      (await api.api.listCatalogueAgents({
        query: {
          limit: 200,
          ...(q.q ? { q: q.q } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.kind ? { kind: q.kind } : {}),
        },
      })) as CatalogueAgentList,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });

/** One agent. The SDK encodes the id, so an installed agent's `role/variant` travels as `role%2Fvariant`. */
export const useCatalogueAgent = (id: string) =>
  useQuery({
    queryKey: agentCatalogueKeys.one(id),
    queryFn: async () =>
      (await api.api.getCatalogueAgent({ params: { id } })) as CatalogueAgentDetail,
    enabled: !!id,
  });

export function useUpdateCatalogueAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; body: UpdateCatalogueAgent }) =>
      (await api.api.updateCatalogueAgent({
        params: { id: v.id },
        body: v.body,
      })) as CatalogueAgent,
    onSettled: () => qc.invalidateQueries({ queryKey: agentCatalogueKeys.all }),
  });
}
