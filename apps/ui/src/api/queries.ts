import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '@kramahq/sdk';
import type {
  CheckMachine,
  CreateRun,
  OrgRole,
  ReassignDecision,
  ResolveDecision,
  SetOrgSandboxes,
  SetQuotas,
  SystemHealth,
} from '@kramahq/contract';
import type { OrgSandboxes, OrgUsage } from '@/lib/quotas';
import type { DecisionQuery, RunQuery } from '@kramahq/sdk';
import { api } from './client';
import { fetchChangeContent } from '@/lib/attachments';
import { useHidden } from '@/lib/pending-removals';
import { installing } from '@/lib/system-health';

/** One place for query keys, so the live layer can invalidate exactly what an event touches. */
export const keys = {
  capabilities: ['capabilities'] as const,
  me: ['me'] as const,
  projects: ['projects'] as const,
  runs: (q?: RunQuery) => ['runs', q ?? {}] as const,
  run: (id: string) => ['run', id] as const,
  decisions: (q?: DecisionQuery) => ['decisions', q ?? {}] as const,
  runDecisions: (id: string) => ['run-decisions', id] as const,
  packs: ['packs'] as const,
  pack: (id: string) => ['pack', id] as const,
  activity: (runId: string) => ['activity', runId] as const,
  runChanges: (runId: string) => ['run-changes', runId] as const,
  runSteps: (runId: string) => ['run-steps', runId] as const,
  // All under `schedules`, so one invalidation refreshes the list, a detail and its history.
  schedules: ['schedules'] as const,
  schedule: (id: string) => ['schedules', id] as const,
  scheduleRuns: (id: string) => ['schedules', id, 'runs'] as const,
};

// Things that rarely change are cached for a long time; work state is kept fresh by the live event stream.
export const useCapabilities = () =>
  useQuery({
    queryKey: keys.capabilities,
    queryFn: () => api.capabilities(),
    staleTime: 5 * 60_000,
  });
export const useAllowedBackends = () =>
  useQuery({
    queryKey: ['allowed-backends'],
    queryFn: () => api.allowedBackends(),
    staleTime: 60_000,
  });
export const useBackends = () =>
  useQuery({
    queryKey: ['backends'],
    queryFn: () => api.api.listBackends({ query: { limit: 100 } }),
    staleTime: 60_000,
  });
/** A pack's sandbox setting and what it comes to where agents run. Shares its cache with the pack page's card. */
export const usePackSandbox = (packId: string | undefined, enabled = true) =>
  useQuery({
    queryKey: ['pack-sandbox', packId],
    queryFn: () => api.api.getPackSandbox({ params: { id: packId as `pack_${string}` } }),
    enabled: enabled && !!packId,
    retry: false,
  });
export const useAgentDefinitions = () =>
  useQuery({
    queryKey: ['agent-definitions'],
    queryFn: () => api.api.listAgentDefinitions({ query: { limit: 100 } }),
    staleTime: 60_000,
  });
export const useMe = () =>
  useQuery({ queryKey: keys.me, queryFn: () => api.me(), staleTime: 5 * 60_000 });
export const useProjects = () =>
  useQuery({ queryKey: keys.projects, queryFn: () => api.projects.list(), staleTime: 60_000 });
export const usePacks = () => {
  // A pack being removed (held for "Undo") is already gone from every list.
  const hidden = useHidden('pack');
  return useQuery({
    queryKey: keys.packs,
    queryFn: () => api.packs.list(),
    staleTime: 60_000,
    select: (d) => ({ ...d, items: d.items.filter((p) => !hidden(p.id)) }),
  });
};
export const usePack = (id: string | undefined) =>
  useQuery({
    queryKey: keys.pack(id ?? ''),
    queryFn: () => api.packs.get(id!),
    enabled: !!id,
    staleTime: 60_000,
  });

export const useRuns = (q?: RunQuery) =>
  useQuery({
    queryKey: keys.runs(q),
    queryFn: ({ signal }) => api.runs.list({ limit: 100, ...q }, signal),
    placeholderData: keepPreviousData,
  });
export const useRun = (id: string) =>
  useQuery({ queryKey: keys.run(id), queryFn: () => api.runs.get(id, ['phases']) });

/** An artifact's details (name, type, size). They do not change, so they are cached for a while. */
export const useArtifact = (id: string) =>
  useQuery({
    queryKey: ['artifact', id] as const,
    queryFn: () => api.artifacts.get(id),
    staleTime: 5 * 60_000,
  });

/** What each agent turn changed in its workspace, and the steps they are shown under. */
export const useRunChanges = (runId: string) =>
  useQuery({
    queryKey: keys.runChanges(runId),
    queryFn: ({ signal }) =>
      api.api.listRunChanges({ params: { id: runId }, query: { limit: 200 }, signal }),
    // A turn that ends while the page is open shows up without a reload.
    refetchInterval: 8_000,
  });
export const useRunSteps = (runId: string) =>
  useQuery({
    queryKey: keys.runSteps(runId),
    queryFn: ({ signal }) =>
      api.api.listSteps({ params: { id: runId }, query: { limit: 200 }, signal }),
    staleTime: 10_000,
  });
/** The text of a changed file, or the diff of a turn, by its hash. It never changes. */
export const useChangeContent = (runId: string, sha256: string | undefined) =>
  useQuery({
    queryKey: ['change-content', runId, sha256] as const,
    queryFn: ({ signal }) => fetchChangeContent(runId, sha256!, signal),
    enabled: !!sha256,
    staleTime: Infinity,
  });

export const useDecisions = (q?: DecisionQuery) =>
  useQuery({
    queryKey: keys.decisions(q),
    queryFn: ({ signal }) => api.decisions.list({ limit: 100, ...q }, signal),
    placeholderData: keepPreviousData,
  });
export const useRunDecisions = (id: string) =>
  useQuery({
    queryKey: keys.runDecisions(id),
    queryFn: () => api.runs.decisions(id, { status: 'pending' }),
  });

/** Every decision of a run, answered or not: the Live view tells the story of both. */
export const useRunDecisionHistory = (id: string) =>
  useQuery({
    queryKey: [...keys.runDecisions(id), 'all'],
    queryFn: () => api.runs.decisions(id, { limit: 100 }),
  });

export function useResolveDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ResolveDecision }) =>
      api.decisions.resolve(id, body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['decisions'] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void qc.invalidateQueries({ queryKey: ['run'] });
    },
  });
}

function invalidateDecisions(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: ['decisions'] });
  void qc.invalidateQueries({ queryKey: ['run-decisions'] });
  void qc.invalidateQueries({ queryKey: ['runs'] });
  void qc.invalidateQueries({ queryKey: ['run'] });
}

/** Snoozes a waiting decision until a time: the Inbox leaves it out of its default view, and it can still be answered. */
export function useDeferDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, until }: { id: string; until: string }) =>
      api.api.deferDecision({ params: { id }, body: { until } }),
    onSettled: () => invalidateDecisions(qc),
  });
}

/** Hands a waiting decision to other people or roles. */
export function useReassignDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ReassignDecision }) =>
      api.api.reassignDecision({ params: { id }, body }),
    onSettled: () => invalidateDecisions(qc),
  });
}

/** Pause, resume or stop. Resume may carry a note for the lead; without one it is the plain call. */
export function useRunAction(action: 'pause' | 'resume' | 'stop') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (arg: string | { id: string; context?: string }) => {
      const { id, context } = typeof arg === 'string' ? { id: arg, context: undefined } : arg;
      return action === 'resume' && context?.trim()
        ? api.api.resumeRun({ params: { id }, body: { context: context.trim() } })
        : api.runs[action](id);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void qc.invalidateQueries({ queryKey: ['run'] });
    },
  });
}

/**
 * Asks a completed run for more ("make the title bigger"). The run comes back running, so the page shows that at once,
 * before the refetch brings the new phase.
 */
export function useFollowUp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      api.api.followUpRun({ params: { id }, body: { text } }),
    onSuccess: (run) =>
      qc.setQueryData(keys.run(run.id), (old: typeof run | undefined) =>
        old ? { ...old, ...run } : run,
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['runs'] });
      void qc.invalidateQueries({ queryKey: ['run'] });
    },
  });
}

export function useCreateRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateRun) => api.runs.create(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['runs'] }),
  });
}

// ---- Usage and limits ------------------------------------------------------------

/** An organisation's usage against its limits. Run events refresh it, so it follows the work. */
export const useOrgUsage = (orgId: string | undefined) =>
  useQuery({
    queryKey: ['usage', orgId] as const,
    queryFn: () => api.api.getOrgUsage({ params: { orgId: orgId! } }),
    enabled: !!orgId,
    staleTime: 30_000,
    retry: false,
  });

export function useSetQuotas(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetQuotas) => api.api.setOrgQuotas({ params: { orgId }, body }),
    onSuccess: (usage: OrgUsage) => {
      qc.setQueryData(['usage', orgId], usage);
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

// ---- Sandboxes ---------------------------------------------------------------

/** An organisation's sandbox tier and pool, for its administrators (the dense tier and the warm pool, counts only). */
export const useOrgSandboxes = (orgId: string | undefined) =>
  useQuery({
    queryKey: ['sandboxes', orgId] as const,
    queryFn: () => api.api.getOrgSandboxes({ params: { orgId: orgId! } }),
    enabled: !!orgId,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });

export function useSetSandboxes(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetOrgSandboxes) => api.api.setOrgSandboxes({ params: { orgId }, body }),
    onSuccess: (view: OrgSandboxes) => qc.setQueryData(['sandboxes', orgId], view),
  });
}

// ---- Schedules ---------------------------------------------------------------

export const useSchedules = () =>
  useQuery({
    queryKey: [...keys.schedules, 'list'],
    queryFn: () => api.api.listSchedules({ query: { limit: 100 } }),
    placeholderData: keepPreviousData,
  });
export const useSchedule = (id: string) =>
  useQuery({
    queryKey: keys.schedule(id),
    queryFn: () => api.api.getSchedule({ params: { id } }),
  });
export const useScheduleRuns = (id: string) =>
  useQuery({
    queryKey: keys.scheduleRuns(id),
    queryFn: () => api.api.listScheduleRuns({ params: { id }, query: { limit: 50 } }),
  });

/** The next fire times of a trigger, as the server works them out. Only asked once the fields could be a trigger. */
export const useSchedulePreview = (trigger: Record<string, unknown> | undefined) =>
  useQuery({
    queryKey: ['schedule-preview', trigger],
    queryFn: () => api.api.previewSchedule({ body: { trigger: trigger!, count: 5 } }),
    enabled: !!trigger,
    retry: false,
    staleTime: 30_000,
  });

export type ScheduleAction = 'pause' | 'resume' | 'fire' | 'delete';

export function useScheduleAction(action: ScheduleAction) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const params = { id };
      switch (action) {
        case 'pause':
          return api.api.pauseSchedule({ params });
        case 'resume':
          return api.api.resumeSchedule({ params });
        case 'fire':
          return api.api.fireSchedule({ params });
        case 'delete':
          return api.api.deleteSchedule({ params });
      }
    },
    onSettled: async (_data, _error, id) => {
      if (action === 'delete') qc.removeQueries({ queryKey: keys.schedule(id) });
      // A delete waits for the list, so a schedule held for "Undo" is not shown again before it has gone.
      const list = qc.invalidateQueries({ queryKey: keys.schedules });
      if (action === 'delete') await list;
      // A fired schedule has a new run, and a run it started changes its "last run".
      if (action === 'fire') void qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useCreateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => api.api.createSchedule({ body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.schedules }),
  });
}

/**
 * Changes a schedule with the version it was read at (`If-Match`), so a change made by someone else since is refused
 * with 412 and not written over.
 */
export function useUpdateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; version: number | undefined; body: Record<string, unknown> }) =>
      api.api.patchSchedule({
        params: { id: v.id },
        body: v.body,
        // A server too old to say the version gets a version no schedule has, so the change is refused, not forced.
        ifMatch: `v${v.version ?? 0}`,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.schedules }),
  });
}

// ---- Runners (machines) ------------------------------------------------------------

export const runnerKeys = {
  all: ['runners'] as const,
  settings: ['runner-settings'] as const,
  rollout: ['runner-rollout'] as const,
  enrolments: ['runner-enrolments'] as const,
};

type RunnerList = Awaited<ReturnType<typeof api.api.listRunners>> & {
  /** Set when this server has no machines feature at all (it answered 501), with its own word on why. */
  unavailable?: string;
};

async function listRunners(): Promise<RunnerList> {
  try {
    return await api.api.listRunners({ query: { limit: 200 } });
  } catch (e) {
    // Not a fault to retry: the server is telling us it does not do this. It is an answer, and is kept as one.
    if (e instanceof ApiError && e.status === 501)
      return { items: [], unavailable: e.message } as unknown as RunnerList;
    throw e;
  }
}

/** The machines you may see: an administrator sees the organisation's, anyone else their own (the server decides). */
export const useRunners = (opts: { poll?: boolean } = {}) =>
  useQuery({
    queryKey: [...runnerKeys.all, 'list'],
    queryFn: listRunners,
    placeholderData: keepPreviousData,
    // What a server cannot do does not change while the page is open, so it is asked once.
    staleTime: (q) => (q.state.data?.unavailable ? Infinity : 0),
    // The connect page watches for a machine attaching.
    refetchInterval: (q) => (opts.poll && !q.state.data?.unavailable ? 3000 : false),
  });

// ---- System health -------------------------------------------------------------------

const systemHealthKey = ['system-health'] as const;

/** Which agents each machine can run. Asked again by itself only while something is being installed. */
export const useSystemHealth = () =>
  useQuery({
    queryKey: systemHealthKey,
    queryFn: () => api.api.getSystemHealth({}),
    retry: false,
    refetchInterval: (q) => (installing(q.state.data?.machines) ? 3000 : false),
  });

/** Has a machine looked at again, or an agent installed on it; the answer takes that machine's place in the list. */
export function useCheckMachine() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CheckMachine) => api.api.checkSystemHealth({ body }),
    onSuccess: (machine) =>
      qc.setQueryData<SystemHealth>(systemHealthKey, (was) =>
        was
          ? { machines: was.machines.map((m) => (m.id === machine.id ? machine : m)) }
          : undefined,
      ),
    onError: () => void qc.invalidateQueries({ queryKey: systemHealthKey }),
  });
}

const backendModelsKey = (id: string) => ['backend-models', id] as const;

/** The models an agent of this kind can use, as its provider lists them now. The server remembers the answer. */
export const useBackendModels = (id: string) =>
  useQuery({
    queryKey: backendModelsKey(id),
    queryFn: () => api.api.getBackendModels({ params: { id } }),
    enabled: id !== '',
    staleTime: 60_000,
    retry: false,
  });

/** Has the provider asked again; the answer takes the place of the list. */
export function useRefreshBackendModels(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.api.refreshBackendModels({ params: { id } }),
    onSuccess: (models) => qc.setQueryData(backendModelsKey(id), models),
  });
}

export function useRevokeRunner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.api.revokeRunner({ params: { id } }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: runnerKeys.all });
      void qc.invalidateQueries({ queryKey: ['usage'] });
    },
  });
}

/** Renames a machine: its owner or an administrator. */
export function useRenameRunner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.api.updateRunner({ params: { id }, body: { name } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: runnerKeys.all }),
  });
}

export const useRunnerSettings = (enabled: boolean) =>
  useQuery({
    queryKey: runnerKeys.settings,
    queryFn: () => api.api.getRunnerSettings({}),
    enabled,
    retry: false,
  });

export function useUpdateRunnerSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      enrolmentEnabled?: boolean;
      attachRole?: OrgRole;
      updatePolicy?: 'auto' | 'approve' | 'pinned';
      pinnedVersion?: string | null;
      approvedVersion?: string | null;
      channel?: 'stable' | 'beta';
    }) => api.api.updateRunnerSettings({ body }),
    onSuccess: (s) => {
      qc.setQueryData(runnerKeys.settings, s);
      void qc.invalidateQueries({ queryKey: runnerKeys.all });
    },
  });
}

/** The deployment's rollout of runner versions. Read by organisation administrators, edited by platform ones. */
export const useRunnerRollout = (enabled: boolean) =>
  useQuery({
    queryKey: runnerKeys.rollout,
    queryFn: () => api.api.getRunnerRollout({}),
    enabled,
    retry: false,
  });

export function useUpdateRunnerRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      minimum?: string | null;
      recommended?: { stable?: string | null; beta?: string | null };
      percentage?: number;
      stopped?: boolean;
    }) => api.api.updateRunnerRollout({ body }),
    onSuccess: (r) => {
      qc.setQueryData(runnerKeys.rollout, r);
      void qc.invalidateQueries({ queryKey: runnerKeys.all });
    },
  });
}

export const useEnrolmentTokens = (enabled: boolean) =>
  useQuery({
    queryKey: runnerKeys.enrolments,
    queryFn: () => api.api.listEnrolmentTokens({}),
    enabled,
    retry: false,
  });

export function useCreateEnrolmentToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (label?: string) => api.api.createEnrolmentToken({ body: label ? { label } : {} }),
    onSettled: () => void qc.invalidateQueries({ queryKey: runnerKeys.enrolments }),
  });
}

/** Ends an enrolment token nobody used yet. Administrators only. */
export function useRevokeEnrolmentToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.api.revokeEnrolmentToken({ params: { id } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: runnerKeys.enrolments }),
  });
}

// ---- Credentials (the organisation's secrets; values are write-only) -----------

const secretKeys = { list: ['org-secrets'] as const, settings: ['org-secret-settings'] as const };

export const useOrgSecrets = (enabled = true) =>
  useQuery({
    queryKey: secretKeys.list,
    queryFn: () => api.api.listOrgSecrets({}),
    staleTime: 30_000,
    retry: false,
    enabled,
  });

export const useOrgSecretSettings = () =>
  useQuery({
    queryKey: secretKeys.settings,
    queryFn: () => api.api.getOrgSecretSettings({}),
    staleTime: 60_000,
    retry: false,
  });

type SecretBody = Parameters<typeof api.api.createOrgSecret>[0]['body'];
type SecretPatch = Parameters<typeof api.api.updateOrgSecret>[0]['body'];
type SecretSettingsBody = Parameters<typeof api.api.updateOrgSecretSettings>[0]['body'];

export function useCreateSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SecretBody) => api.api.createOrgSecret({ body }),
    onSettled: () => qc.invalidateQueries({ queryKey: secretKeys.list }),
  });
}
export function useUpdateSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { name: string; body: SecretPatch }) =>
      api.api.updateOrgSecret({ params: { name: v.name }, body: v.body }),
    onSettled: () => qc.invalidateQueries({ queryKey: secretKeys.list }),
  });
}
export function useDeleteSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.api.deleteOrgSecret({ params: { name } }),
    onSettled: () => qc.invalidateQueries({ queryKey: secretKeys.list }),
  });
}
export const useTestSecret = () =>
  useMutation({ mutationFn: (name: string) => api.api.testOrgSecret({ params: { name } }) });
export function useUpdateSecretSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SecretSettingsBody) => api.api.updateOrgSecretSettings({ body }),
    onSuccess: (s) => qc.setQueryData(secretKeys.settings, s),
    onSettled: () => qc.invalidateQueries({ queryKey: secretKeys.list }),
  });
}

// ---- People and their roles -------------------------------------------------------------------------------------

const memberKeys = { list: ['members'] as const };

/** The people of the organisation. Only an administrator may ask, so it is off for everyone else. */
export const useMembers = (enabled = true) =>
  useQuery({
    queryKey: memberKeys.list,
    queryFn: () => api.api.listMembers({}),
    staleTime: 15_000,
    retry: false,
    enabled,
  });

export function useUpdateMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { userId: string; role: UpdateMemberBody['role'] }) =>
      api.api.updateMember({ params: { userId: v.userId }, body: { role: v.role } }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: memberKeys.list });
      // Changing one's own role changes what the menu offers.
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
}
type UpdateMemberBody = Parameters<typeof api.api.updateMember>[0]['body'];
