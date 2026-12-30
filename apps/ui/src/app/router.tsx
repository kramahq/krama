import { QueryClient } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from '@tanstack/react-router';
import { AboutPage } from '@/pages/about';
import { HomePage } from '@/pages/home';
import { InboxPage } from '@/pages/inbox';
import { NewRunPage } from '@/pages/new-run';
import { NotFound, RouteError } from '@/pages/errors';
import { EditSchedulePage } from '@/pages/edit-schedule';
import { NewSchedulePage } from '@/pages/new-schedule';
import { Placeholder } from '@/pages/placeholder';
import { RunDetailPage, type RunTab } from '@/pages/run-detail';
import { RunsPage } from '@/pages/runs';
import { ConnectRunnerPage, RunnersPage } from '@/pages/runners';
import { SystemHealthPage } from '@/pages/system-health';
import { PacksPage, PackDetailPage, AgentsPage, AgentDetailPage } from '@/pages/library';
import { ScheduleDetailPage, SchedulesPage } from '@/pages/schedules';
import { CredentialsPage } from '@/pages/credentials';
import { PeoplePage } from '@/pages/people';
import { GitHomePage } from '@/pages/git-home';
import { AgentCataloguePage } from '@/pages/agent-catalogue';
import { AgentCatalogueDetailPage } from '@/pages/agent-catalogue-detail';
import { ToolDetailPage } from '@/pages/tool-detail';
import { ToolEditPage, ToolNewPage } from '@/pages/tool-new';
import { ToolsPage } from '@/pages/tools';
import { UsagePage } from '@/pages/usage';
import { StudioAgentPage } from '@/pages/studio/agent';
import { StudioFilePage } from '@/pages/studio/file';
import { StudioHomePage } from '@/pages/studio/home';
import { StudioNewPage } from '@/pages/studio/new';
import { StudioPublishPage } from '@/pages/studio/publish';
import { StudioTryPage } from '@/pages/studio/try';
import { StudioViewPage } from '@/pages/studio/view';
import { StudioWorkspacePage } from '@/pages/studio/workspace';
import {
  STUDIO_TABS,
  STUDIO_VIEW_TABS,
  type StudioTab,
  type StudioViewTab,
} from '@/components/studio/types';
import { Shell } from './shell';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** Only the params that are set, so a link does not have to name the ones it does not care about. */
const given = <K extends string>(key: K, v: unknown): { [P in K]?: string } => {
  const s = str(v);
  return s === undefined ? {} : ({ [key]: s } as { [P in K]?: string });
};

const root = createRootRoute({
  component: Shell,
  notFoundComponent: NotFound,
  errorComponent: RouteError,
});

const index = createRoute({
  getParentRoute: () => root,
  path: '/',
  component: HomePage,
});

export const inboxRoute = createRoute({
  getParentRoute: () => root,
  path: '/inbox',
  component: InboxPage,
  validateSearch: (s: Record<string, unknown>): { kind?: string; id?: string } => ({
    ...given('kind', s.kind),
    ...given('id', s.id),
  }),
});

export const runsRoute = createRoute({
  getParentRoute: () => root,
  path: '/runs',
  component: RunsPage,
  validateSearch: (s: Record<string, unknown>): { view?: string; q?: string } => ({
    ...given('view', s.view),
    ...given('q', s.q),
  }),
});

export const newRunRoute = createRoute({
  getParentRoute: () => root,
  path: '/runs/new',
  component: NewRunPage,
  // `pack` is the pack a link elsewhere (Home, a pack's page) has already chosen.
  validateSearch: (s: Record<string, unknown>): { pack?: string } => given('pack', s.pack),
});

const TABS: readonly RunTab[] = [
  'overview',
  'activity',
  'changes',
  'artifacts',
  'workspace',
  'cost',
];
export const runRoute = createRoute({
  getParentRoute: () => root,
  path: '/runs/$runId',
  component: RunDetailPage,
  validateSearch: (s: Record<string, unknown>): { tab?: RunTab; file?: string } =>
    (TABS as readonly unknown[]).includes(s.tab)
      ? { tab: s.tab as RunTab, ...(typeof s.file === 'string' && s.file ? { file: s.file } : {}) }
      : {},
});

const later = (path: string, title: string, sub: string, task: string, text: string) =>
  createRoute({
    getParentRoute: () => root,
    path,
    component: () => (
      <Placeholder title={title} sub={sub} task={task}>
        {text}
      </Placeholder>
    ),
  });

const catalogSearch = (s: Record<string, unknown>) => ({
  ...given('q', s.q),
  ...given('filter', s.filter),
});
const packsRoute = createRoute({
  getParentRoute: () => root,
  path: '/packs',
  component: PacksPage,
  validateSearch: catalogSearch,
});
const packDetailRoute = createRoute({
  getParentRoute: () => root,
  path: '/packs/$packId',
  component: PackDetailPage,
});
const agentsRoute = createRoute({
  getParentRoute: () => root,
  path: '/agents',
  component: AgentsPage,
  validateSearch: catalogSearch,
});
const agentDetailRoute = createRoute({
  getParentRoute: () => root,
  path: '/agents/$definitionId',
  component: AgentDetailPage,
});

// The tool catalogue. The search and the chosen filter live in the address.
export const toolsRoute = createRoute({
  getParentRoute: () => root,
  path: '/tools',
  component: ToolsPage,
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: string } => ({
    ...given('q', s.q),
    ...given('status', s.status),
  }),
});

// The agent catalogue: the agents a team may be given, found by what they do. The search and the filter live in the
// address. An installed agent's id holds a slash (`role/variant`); the router encodes it in the path.
export const agentCatalogueRoute = createRoute({
  getParentRoute: () => root,
  path: '/agent-catalogue',
  component: AgentCataloguePage,
  validateSearch: (s: Record<string, unknown>): { q?: string; status?: string; kind?: string } => ({
    ...given('q', s.q),
    ...given('status', s.status),
    ...given('kind', s.kind),
  }),
});
const agentCatalogueDetailRoute = createRoute({
  getParentRoute: () => root,
  path: '/agent-catalogue/$id',
  component: AgentCatalogueDetailPage,
});
const toolNewRoute = createRoute({
  getParentRoute: () => root,
  path: '/tools/new',
  component: ToolNewPage,
});
const toolEditRoute = createRoute({
  getParentRoute: () => root,
  path: '/tools/$id/edit',
  component: ToolEditPage,
});
const toolDetailRoute = createRoute({
  getParentRoute: () => root,
  path: '/tools/$id',
  component: ToolDetailPage,
});

export const schedulesRoute = createRoute({
  getParentRoute: () => root,
  path: '/schedules',
  component: SchedulesPage,
  validateSearch: (s: Record<string, unknown>): { view?: string } => given('view', s.view),
});
const newScheduleRoute = createRoute({
  getParentRoute: () => root,
  path: '/schedules/new',
  component: NewSchedulePage,
});
const editScheduleRoute = createRoute({
  getParentRoute: () => root,
  path: '/schedules/$scheduleId/edit',
  component: EditSchedulePage,
});
const scheduleRoute = createRoute({
  getParentRoute: () => root,
  path: '/schedules/$scheduleId',
  component: ScheduleDetailPage,
});

const usageRoute = createRoute({
  getParentRoute: () => root,
  path: '/usage',
  component: UsagePage,
});

export const runnersRoute = createRoute({
  getParentRoute: () => root,
  path: '/runners',
  component: RunnersPage,
  validateSearch: (s: Record<string, unknown>): { runner?: string } => ({
    ...given('runner', s.runner),
  }),
});
export const systemHealthRoute = createRoute({
  getParentRoute: () => root,
  path: '/health',
  component: SystemHealthPage,
  validateSearch: (s: Record<string, unknown>): { agent?: string } => ({
    ...given('agent', s.agent),
  }),
});
const connectRunnerRoute = createRoute({
  getParentRoute: () => root,
  path: '/runners/connect',
  component: ConnectRunnerPage,
});
const credentialsRoute = createRoute({
  getParentRoute: () => root,
  path: '/settings/credentials',
  component: CredentialsPage,
});
const peopleRoute = createRoute({
  getParentRoute: () => root,
  path: '/settings/people',
  component: PeoplePage,
});
// Where what is made here is kept in git: the repositories, and whether each was pushed.
const gitHomeRoute = createRoute({
  getParentRoute: () => root,
  path: '/settings/git-home',
  component: GitHomePage,
});

// The version that runs here, and what it runs with.
const aboutRoute = createRoute({
  getParentRoute: () => root,
  path: '/about',
  component: AboutPage,
});

// The Studio (UI-SPEC section 2). The tab and the file shown live in the address, so a link keeps them.
const oneOf =
  <T extends string>(key: string, values: readonly T[]) =>
  (v: unknown): { [k: string]: T } =>
    (values as readonly unknown[]).includes(v) ? { [key]: v as T } : {};
const studioRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio',
  component: StudioHomePage,
});
const studioNewRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/new',
  component: StudioNewPage,
  // `from`: the pack to copy, chosen by the link that led here.
  validateSearch: (s: Record<string, unknown>): { from?: string } => given('from', s.from),
});
const studioViewRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/view/$packId',
  component: StudioViewPage,
  validateSearch: (s: Record<string, unknown>): { tab?: StudioViewTab } =>
    oneOf('tab', STUDIO_VIEW_TABS)(s.tab),
});
const studioPackRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/p/$name',
  component: StudioWorkspacePage,
  // `from` and `to`: two states compared on the Changes tab ("Read this version").
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: StudioTab; from?: string; to?: string } => ({
    ...oneOf('tab', STUDIO_TABS)(s.tab),
    ...given('from', typeof s.from === 'number' ? String(s.from) : s.from),
    ...given('to', typeof s.to === 'number' ? String(s.to) : s.to),
  }),
});
const studioAgentRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/p/$name/agent/$agentId',
  component: StudioAgentPage,
});
const studioPublishRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/p/$name/publish',
  component: StudioPublishPage,
});
const studioTryRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/p/$name/try',
  component: StudioTryPage,
});
const studioFileRoute = createRoute({
  getParentRoute: () => root,
  path: '/studio/p/$name/file',
  component: StudioFilePage,
  validateSearch: (s: Record<string, unknown>): { path?: string } => given('path', s.path),
});

const tree = root.addChildren([
  index,
  inboxRoute,
  runsRoute,
  newRunRoute,
  runRoute,
  packsRoute,
  packDetailRoute,
  agentsRoute,
  agentDetailRoute,
  toolsRoute,
  toolNewRoute,
  toolEditRoute,
  toolDetailRoute,
  agentCatalogueRoute,
  agentCatalogueDetailRoute,
  schedulesRoute,
  newScheduleRoute,
  scheduleRoute,
  editScheduleRoute,
  usageRoute,
  runnersRoute,
  systemHealthRoute,
  connectRunnerRoute,
  credentialsRoute,
  peopleRoute,
  gitHomeRoute,
  aboutRoute,
  later(
    '/memory',
    'Memory',
    'What agents have learned, and what they are proposing to remember',
    'U4',
    'Scopes, the proposals queue with provenance, and the untrusted-source badge.',
  ),
  studioRoute,
  studioNewRoute,
  studioViewRoute,
  studioPackRoute,
  studioAgentRoute,
  studioPublishRoute,
  studioTryRoute,
  studioFileRoute,
  later(
    '/fleet',
    'Fleet',
    'The agents that are running, and how each backend is doing',
    'U5',
    'Instances, backend load, health and cost where reported, and the playground.',
  ),
  later(
    '/governance',
    'Governance',
    'Budgets, audit, permissions and allowed backends',
    'U5',
    'Unit-aware budgets and usage, the audit log, and what each pack and agent holds.',
  ),
]);

/** The app's router. Tests pass an in-memory history; the browser uses its own. */
export function createAppRouter(_qc: QueryClient, history?: RouterHistory) {
  return createRouter({
    routeTree: tree,
    defaultPreload: 'intent',
    defaultNotFoundComponent: NotFound,
    ...(history ? { history } : {}),
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
