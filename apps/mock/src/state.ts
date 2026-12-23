import type {
  ActivityItem,
  Agent,
  AgentDefinition,
  AgentHealth,
  Artifact,
  AuditEntry,
  BackendDescriptor,
  Capabilities,
  Decision,
  EventEnvelope,
  MemoryRecord,
  MemoryScope,
  Operation,
  OrgMember,
  OrgSecretView,
  QuotaOverrides,
  RunnerRolloutView,
  RunnerSettingsView,
  RunnerSummary,
  Pack,
  Project,
  Run,
  Schedule,
  Step,
} from '@kramahq/contract';
import { fixture } from './fixtures.js';
import { serverHealth } from './health.js';
import { definitions, packs } from './seed/packs.js';
import {
  agents,
  audit,
  memory,
  memoryScopes,
  orgMembers,
  orgSecrets,
  projects,
  schedules,
} from './seed/platform.js';
import {
  activity,
  artifactContent,
  artifacts,
  decisions,
  findings,
  runs,
  steps,
  workspaceFiles,
} from './seed/runs.js';

export interface MockState {
  capabilities: Capabilities;
  backends: BackendDescriptor[];
  packs: Pack[];
  definitions: AgentDefinition[];
  projects: Project[];
  runs: Run[];
  decisions: Decision[];
  artifacts: Artifact[];
  artifactContent: typeof artifactContent;
  steps: Step[];
  activity: ActivityItem[];
  findings: typeof findings;
  workspaceFiles: Record<string, string>;
  agents: Agent[];
  memory: MemoryRecord[];
  memoryScopes: MemoryScope[];
  schedules: Schedule[];
  audit: AuditEntry[];
  operations: Map<string, Operation>;
  events: EventEnvelope[];
  /** Next event cursor. */
  seq: number;
  /** Simulated outage: SSE stays silent when true. */
  streamPaused: boolean;
  /** The limits set for the one organisation the mock holds. */
  quotas: QuotaOverrides;
  /** The machines attached to the organisation, with the settings and enrolment tokens that go with them. */
  runners: RunnerSummary[];
  /** What the server's own machine says about each agent; the check route changes it. */
  health: AgentHealth[];
  runnerSettings: RunnerSettingsView;
  /** The deployment's rollout of runner versions (without `canEdit` and `versions`, which are worked out). */
  rollout: Omit<RunnerRolloutView, 'canEdit' | 'versions'>;
  enrolments: EnrolmentRecord[];
  /** The people of the organisation and their roles. */
  members: OrgMember[];
  /** The organisation's secrets, by name. Only what may be shown: a value is never kept here. */
  secrets: OrgSecretView[];
  /** Where new secret values go. */
  secretSettings: SecretSettings;
}

export interface SecretSettings {
  backend: 'internal' | 'vault';
  vault?: {
    address: string;
    mount: string;
    pathPrefix: string;
    namespace?: string;
    tokenSet: boolean;
  };
  updatedAt?: string;
  updatedBy?: string;
}

export interface EnrolmentRecord {
  id: string;
  label?: string;
  createdBy: string;
  createdByName?: string;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
  runnerId?: string;
  revokedAt?: string;
  revokedBy?: string;
  state: 'unused' | 'used' | 'expired' | 'revoked';
}

const clone = <T>(v: T): T => structuredClone(v);

export function createState(): MockState {
  const capabilities = fixture<Capabilities>('capabilities.json');
  const template = fixture<BackendDescriptor>('backend-descriptor.json');
  const versions: Record<string, string> = {
    'a2a-claude': '1.2.0',
    'a2a-codex': '2.2.0',
    'a2a-copilot': '3.1.0',
    'a2a-opencode': '2.2.0',
    'a2a-antigravity': '1.2.0',
  };
  const backends = capabilities.backends.map((b): BackendDescriptor => ({
    ...template,
    id: b.wrapper,
    label: b.label,
    providerKey: b.wrapper.replace(/^a2a-/, ''),
    models: b.models,
    origin: 'builtin',
    package: {
      name: b.wrapper,
      bin: b.wrapper,
      install: `npm i -g ${b.wrapper}${versions[b.wrapper] ? `@${versions[b.wrapper]}` : ''}`,
      ...(versions[b.wrapper] ? { minVersion: versions[b.wrapper] } : {}),
    },
    capabilities: { ...template.capabilities, canOrchestrate: b.canOrchestrate },
  }));
  return {
    capabilities,
    backends,
    packs: clone(packs),
    definitions: clone(definitions),
    projects: clone(projects),
    runs: clone(runs),
    decisions: clone(decisions),
    artifacts: clone(artifacts),
    artifactContent,
    steps: clone(steps),
    activity: clone(activity),
    findings: clone(findings),
    workspaceFiles,
    agents: clone(agents),
    memory: clone(memory),
    memoryScopes: clone(memoryScopes),
    schedules: clone(schedules),
    audit: clone(audit),
    operations: new Map(),
    events: [],
    seq: 1,
    streamPaused: false,
    quotas: {},
    runners: [],
    health: serverHealth(),
    runnerSettings: {
      enrolmentEnabled: false,
      attachRole: 'operator',
      updatePolicy: 'auto',
      channel: 'stable',
    },
    rollout: {
      minimum: '0.8.0',
      recommended: { stable: '1.0.0' },
      percentage: 100,
      stopped: false,
    },
    enrolments: [],
    members: clone(orgMembers),
    secrets: clone(orgSecrets),
    secretSettings: { backend: 'internal' },
  };
}
