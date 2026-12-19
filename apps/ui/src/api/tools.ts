import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AddTool, Tool, ToolDetail, ToolStatus, UpdateTool } from '@kramahq/contract';
import { api } from './client';

// ---- The tool catalogue: what the agents here may be given -----------------------------------------------------------

/** All under `tools`, so one invalidation refreshes the list, a search and a tool's page. */
export const toolKeys = {
  all: ['tools'] as const,
  list: (q: { q?: string; status?: ToolStatus }) => ['tools', 'list', q] as const,
  one: (id: string) => ['tools', 'one', id] as const,
};

export const useTools = (q: { q?: string; status?: ToolStatus } = {}) =>
  useQuery({
    queryKey: toolKeys.list(q),
    queryFn: async () =>
      (await api.api.listTools({
        query: {
          limit: 200,
          ...(q.q ? { q: q.q } : {}),
          ...(q.status ? { status: q.status } : {}),
        },
      })) as { items: Tool[]; total?: number },
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });

export const useTool = (id: string) =>
  useQuery({
    queryKey: toolKeys.one(id),
    queryFn: async () => (await api.api.getTool({ params: { id } })) as ToolDetail,
    enabled: !!id,
  });

export function useAddTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: AddTool) => (await api.api.addTool({ body })) as Tool,
    onSettled: () => qc.invalidateQueries({ queryKey: toolKeys.all }),
  });
}

export function useUpdateTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; body: UpdateTool }) =>
      (await api.api.updateTool({ params: { id: v.id }, body: v.body })) as Tool,
    onSettled: () => qc.invalidateQueries({ queryKey: toolKeys.all }),
  });
}

export function useRemoveTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.api.removeTool({ params: { id } }),
    onSuccess: (_r, id) => qc.removeQueries({ queryKey: toolKeys.one(id) }),
    onSettled: () => qc.invalidateQueries({ queryKey: toolKeys.list({}).slice(0, 2) }),
  });
}

export const useRenderTool = () =>
  useMutation({
    mutationFn: (v: { id: string; backend: string; windows?: boolean }) =>
      api.api.renderTool({
        params: { id: v.id },
        body: { backend: v.backend, ...(v.windows ? { os: 'windows' as const } : {}) },
      }),
  });
