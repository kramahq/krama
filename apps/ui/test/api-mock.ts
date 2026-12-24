import { vi } from 'vitest';
import { capabilities, decision, me, packs, projects, run, schedule } from './fixtures';

type Fn = ReturnType<typeof vi.fn>;
const page = <T>(items: T[]) => ({ items, total: items.length });

/** A stand-in for the SDK client: every call is a spy, with sensible defaults a test can override. */
export const apiMock: Record<string, Fn | Record<string, Fn>> = {};

export const events = {
  open: vi.fn(),
  last: undefined as
    | undefined
    | { onEvent: (e: unknown) => void; onStatus?: (s: string) => void; topics?: string[] },
};

export function resetApi(): void {
  events.open.mockReset();
  events.last = undefined;
  Object.assign(apiMock, {
    capabilities: vi.fn().mockResolvedValue(capabilities()),
    me: vi.fn().mockResolvedValue(me),
    allowedBackends: vi.fn().mockResolvedValue({
      items: [
        { wrapper: 'a2a-claude', allowed: true },
        { wrapper: 'a2a-copilot', allowed: false },
      ],
    }),
    projects: { list: vi.fn().mockResolvedValue(page(projects)), get: vi.fn() },
    packs: {
      list: vi.fn().mockResolvedValue(page(packs)),
      get: vi.fn().mockImplementation(async (id: string) => packs.find((p) => p.id === id)),
    },
    artifacts: {
      upload: vi.fn().mockImplementation(async (_f: Blob, o: { filename: string }) => ({
        id: `art_${o.filename}`,
        name: o.filename,
      })),
      get: vi.fn().mockImplementation(async (id: string) => ({
        id,
        name: `${id}.txt`,
        mediaType: 'text/plain',
        size: 12,
      })),
    },
    runs: {
      list: vi.fn().mockResolvedValue(page([run()])),
      get: vi.fn().mockResolvedValue(run()),
      create: vi.fn().mockResolvedValue(run({ id: 'run_new' })),
      pause: vi.fn().mockResolvedValue(run({ status: 'paused' })),
      resume: vi.fn().mockResolvedValue(run()),
      stop: vi.fn().mockResolvedValue(run({ status: 'stopped' })),
      activity: vi.fn().mockResolvedValue(page([])),
      allActivity: vi.fn().mockResolvedValue(page([])),
      decisions: vi.fn().mockResolvedValue(page([])),
    },
    decisions: {
      list: vi.fn().mockResolvedValue(page([decision()])),
      get: vi.fn().mockImplementation(async (id: string) => decision({ id })),
      resolve: vi.fn().mockResolvedValue(decision({ status: 'resolved' })),
    },
    api: {
      listBackends: vi.fn().mockResolvedValue(page([])),
      listMembers: vi.fn().mockResolvedValue(page([])),
      updateMember: vi.fn(),
      listAgentDefinitions: vi.fn().mockResolvedValue(page([])),
      getAgentDefinition: vi.fn(),
      previewPack: vi.fn(),
      previewPackUpdate: vi.fn(),
      installPack: vi.fn(),
      updatePack: vi.fn(),
      listPackVersions: vi.fn().mockResolvedValue(page([])),
      rollbackPack: vi.fn(),
      disablePack: vi.fn(),
      enablePack: vi.fn(),
      uninstallPack: vi.fn(),
      getPackSandbox: vi.fn().mockResolvedValue({
        packId: 'pack_demo',
        setting: 'auto',
        canChange: false,
        resolves: [],
      }),
      setPackSandbox: vi.fn(),
      previewAgentDefinition: vi.fn(),
      previewAgentDefinitionUpdate: vi.fn(),
      installAgentDefinition: vi.fn(),
      updateAgentDefinition: vi.fn(),
      listAgentDefinitionVersions: vi.fn().mockResolvedValue(page([])),
      rollbackAgentDefinition: vi.fn(),
      uninstallAgentDefinition: vi.fn(),
      getOperation: vi.fn(),
      listRunChanges: vi.fn().mockResolvedValue(page([])),
      listSteps: vi.fn().mockResolvedValue(page([])),
      getSystemHealth: vi.fn().mockResolvedValue({ machines: [] }),
      checkSystemHealth: vi.fn(),
      listRunners: vi.fn().mockResolvedValue(page([])),
      revokeRunner: vi.fn().mockResolvedValue({}),
      updateRunner: vi.fn().mockResolvedValue({}),
      getRunnerSettings: vi.fn().mockResolvedValue({
        enrolmentEnabled: false,
        attachRole: 'operator',
        updatePolicy: 'auto',
        channel: 'stable',
      }),
      updateRunnerSettings: vi.fn(),
      getRunnerRollout: vi.fn().mockResolvedValue({
        recommended: {},
        percentage: 100,
        stopped: false,
        canEdit: true,
        versions: [],
      }),
      updateRunnerRollout: vi.fn(),
      listEnrolmentTokens: vi.fn().mockResolvedValue(page([])),
      createEnrolmentToken: vi.fn(),
      revokeEnrolmentToken: vi.fn().mockResolvedValue({}),
      getOrgUsage: vi.fn(),
      getOrgSandboxes: vi.fn().mockRejectedValue(new Error('not offered')),
      setOrgSandboxes: vi.fn(),
      listOrgSecrets: vi.fn().mockResolvedValue(page([])),
      createOrgSecret: vi.fn(),
      updateOrgSecret: vi.fn(),
      deleteOrgSecret: vi.fn().mockResolvedValue(undefined),
      testOrgSecret: vi.fn().mockResolvedValue({ present: true, location: 'internal' }),
      getOrgSecretSettings: vi.fn().mockResolvedValue({ backend: 'internal' }),
      updateOrgSecretSettings: vi.fn(),
      setOrgQuotas: vi.fn(),
      listSchedules: vi.fn().mockResolvedValue(page([schedule()])),
      getSchedule: vi
        .fn()
        .mockImplementation(async ({ params }: { params: { id: string } }) =>
          schedule({ id: params.id as never }),
        ),
      createSchedule: vi.fn().mockResolvedValue(schedule({ id: 'sch_new', name: 'Created' })),
      patchSchedule: vi
        .fn()
        .mockImplementation(async ({ body }: { body: object }) =>
          schedule({ ...body, version: 8 }),
        ),
      pauseSchedule: vi.fn().mockResolvedValue(schedule({ status: 'paused' })),
      resumeSchedule: vi.fn().mockResolvedValue(schedule()),
      fireSchedule: vi.fn().mockResolvedValue(run({ id: 'run_fired' })),
      deleteSchedule: vi.fn().mockResolvedValue(undefined),
      listScheduleRuns: vi.fn().mockResolvedValue(page([])),
      listTools: vi.fn().mockResolvedValue(page([])),
      getTool: vi.fn(),
      addTool: vi.fn(),
      updateTool: vi.fn(),
      removeTool: vi.fn().mockResolvedValue(undefined),
      renderTool: vi.fn(),
      listCatalogueAgents: vi.fn().mockResolvedValue(page([])),
      getCatalogueAgent: vi.fn(),
      updateCatalogueAgent: vi.fn(),
      previewSchedule: vi.fn().mockResolvedValue({
        fireTimes: [1, 2, 3].map((d) => new Date(Date.now() + d * 86_400_000).toISOString()),
      }),
    },
    events: vi
      .fn()
      .mockImplementation(
        (o: {
          onEvent: (e: unknown) => void;
          onStatus?: (s: string) => void;
          topics?: string[];
        }) => {
          events.open(o.topics);
          events.last = o;
          queueMicrotask(() => o.onStatus?.('live'));
          return { close: vi.fn(), cursor: () => undefined };
        },
      ),
  });
}
resetApi();
