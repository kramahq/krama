/**
 * Cross-organisation isolation, route by route (M13.0c, ADR-0036).
 *
 * Every route of the contract's route table is called by a member of organisation A against organisation B's data
 * (and the other way round), and must answer 404: the caller learns neither that the thing exists nor anything in it.
 * The same routes called for the caller's own data must work, and nothing in any answer may carry the other
 * organisation's ids or text. A route that is not in `CLASSIFIED` fails the sweep until someone says what it is, so
 * a new route is never silently outside the suite; an entry for a route that no longer exists fails too.
 *
 * One server and one dataset serve the whole file: the seeding (packs and agents installed from git, an agent process,
 * runs, artifacts, a transcript, decisions, schedules, a provider connection, operations, events) takes a few seconds,
 * and the sweeps are a few hundred in-process requests. `KRAMA_SLOW_TESTS=1` adds the own-data calls that clone from
 * git or restart an agent process (installing a pack or an agent, restarting an agent).
 */
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import {
  API_BASE_PATH,
  ROUTES,
  operation,
  type OrgId,
  type Principal,
  type RouteDef,
} from '@kramahq/contract';
import { Git } from '@kramahq/git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';
import { DEMO_BACKEND, DEMO_DEFINITIONS, DEMO_PACK } from '../src/demo/pack.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const DEMO_AGENT = fileURLToPath(new URL('../dist/demo/agent.js', import.meta.url));
const SLOW = process.env['KRAMA_SLOW_TESTS'] === '1';
const git = new Git({ isolated: true });
const ident = {
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'a@example.com',
};
const slash = (p: string): string => p.replace(/\\/g, '/');
const TOKEN = 'test-token-0123456789abcdef';
const V1 = API_BASE_PATH;
const ORG_A = 'org_isoAaaa' as OrgId;
const ORG_B = 'org_isoBbbb' as OrgId;
const ORG_NONE = 'org_isoNone';

// ---- The classification of every route --------------------------------------------------------------------------

/** What a route is, as far as isolation goes. Every operation of the route table has exactly one entry. */
type Entry =
  /** Nothing is read from an organisation and no credential is needed; the reason says why that is safe. */
  | { kind: 'public'; why: string }
  /** Answers for the caller or the platform, not for an organisation's data; the reason says why. */
  | { kind: 'orgless'; why: string }
  /** The server answers 501 today: when the route ships, this entry fails and must become a real one. */
  | { kind: 'unimplemented' }
  /** A route on an organisation's data: other organisation's ids give 404 (a list: none of its items). */
  | { kind: 'scoped'; spec?: Spec }
  /** A route the generic sweep cannot drive; the test named here covers it. */
  | { kind: 'covered'; by: string };

interface Spec {
  /** A list or a creation: nothing in the path names a thing of the other organisation. */
  list?: boolean;
  /** A creation whose body names things of an organisation (its pack, project, preview): aimed at the other's. */
  refs?: boolean;
  /** The request body, built from the ids of the organisation it is aimed at. */
  body?: (i: Ids) => unknown;
  query?: string;
  /** Statuses that count as working for the caller's own data (default 200 for a read, any 2xx for a change). */
  own?: number[];
  /** Slow for the caller's own data (it clones from git or restarts a process): in the exhaustive run only. */
  slow?: boolean;
  /** The status for the other organisation's data (default 404). */
  cross?: number;
  headers?: Record<string, string>;
}
const S = (spec?: Spec): Entry => ({ kind: 'scoped', ...(spec ? { spec } : {}) });
const LIST: Entry = S({ list: true });
const NI: Entry = { kind: 'unimplemented' };
const PUBLIC = (why: string): Entry => ({ kind: 'public', why });
const ORGLESS = (why: string): Entry => ({ kind: 'orgless', why });
const BY = (by: string): Entry => ({ kind: 'covered', by });

const BROWSER_FLOW =
  'a browser step of signing in: it needs no credential, reads no organisation data, and answers with a redirect';
const ONE_OP = { optionId: 'approve' };

const STUDIO = BY(
  'studio-api.test.ts: an organisation lists only its own packs, and every route answers 404 for a pack of another',
);

const TOOLS = BY(
  'tool-catalogue.test.ts: an organisation sees what ships and only its own tools and decisions, and every route answers 404 for a tool of another',
);

const AGENT_CATALOGUE = BY(
  'agent-catalogue.test.ts: an organisation sees what ships and only its own installed agents and decisions; an agent is named by an id two organisations may both use',
);

const GIT_HOME = BY(
  'git-home-api.test.ts: an organisation sees and changes only its own repositories; a repository is named by a name two organisations may both use',
);

const CLASSIFIED: Record<string, Entry> = {
  // The git home: a repository is named by a name of the organisation's choosing, so the sweep by id does not fit.
  getGitHome: GIT_HOME,
  setGitHomeRepository: GIT_HOME,
  removeGitHomeRepository: GIT_HOME,
  pushGitHomeRepository: GIT_HOME,
  getGitHomeContents: GIT_HOME,
  removeGitHomePack: GIT_HOME,
  getGitHomeAgent: GIT_HOME,
  editGitHomeAgent: GIT_HOME,
  updateGitHomeAgentUses: GIT_HOME,
  removeGitHomeAgent: GIT_HOME,
  // The agent catalogue: the reviewed agents have the same ids everywhere, so the sweep by id does not fit.
  listCatalogueAgents: AGENT_CATALOGUE,
  getCatalogueAgent: AGENT_CATALOGUE,
  updateCatalogueAgent: AGENT_CATALOGUE,
  // The tool catalogue: a tool is named by an id two organisations may both use, so the sweep by id does not fit.
  listTools: TOOLS,
  getTool: TOOLS,
  addTool: TOOLS,
  updateTool: TOOLS,
  removeTool: TOOLS,
  renderTool: TOOLS,
  // The Studio: packs are named by their own name, which two organisations may both use, so the sweep by id does not fit.
  getStudioOptions: STUDIO,
  findStudioSkills: STUDIO,
  listStudioPacks: STUDIO,
  createStudioPack: STUDIO,
  getStudioPack: STUDIO,
  deleteStudioPack: STUDIO,
  getStudioDocument: STUDIO,
  getStudioFile: STUDIO,
  changeStudioPack: STUDIO,
  undoStudioChanges: STUDIO,
  discardStudioDraft: STUDIO,
  getStudioDiff: STUDIO,
  getStudioHistory: STUDIO,
  previewStudioPublish: STUDIO,
  publishStudioPack: STUDIO,
  useStudioVersion: STUDIO,
  rollbackStudioPack: STUDIO,
  checkStudioPack: STUDIO,
  tryStudioPack: STUDIO,
  listStudioTrials: STUDIO,
  setStudioRemote: STUDIO,
  pushStudioPack: STUDIO,
  exportStudioPack: STUDIO,
  getCatalogPackDocument: STUDIO,
  // Platform
  getCapabilities: PUBLIC('the same feature flags and limits for everyone; no organisation data'),
  getHealth: PUBLIC('liveness; no organisation data'),
  getMe: BY('the sign-in part: me, X-Krama-Org'),
  patchPreferences: ORGLESS(
    'the caller`s own UI preferences, kept per person, not per organisation',
  ),
  search: NI,
  getOperation: S(),
  cancelOperation: S({ own: [200, 409] }), // 409: the preview has finished
  getSettings: NI,
  patchSettings: NI,
  // Quotas
  getOrgUsage: BY(
    'quotas-api.test.ts: an administrator reads only its own organisation, and a platform administrator any',
  ),
  setOrgQuotas: BY(
    'quotas-api.test.ts: only a platform administrator sets limits, for any organisation',
  ),
  getOrgSandboxes: BY(
    'sandbox-pools.test.ts: an administrator reads only its own organisation`s sandboxes, and counts only',
  ),
  setOrgSandboxes: BY(
    'sandbox-pools.test.ts: an administrator changes only its own organisation, and only to what the platform offers it',
  ),
  // Identity
  signIn: PUBLIC(BROWSER_FLOW),
  signInToOrganization: PUBLIC(BROWSER_FLOW),
  completeSignIn: PUBLIC(BROWSER_FLOW),
  getSession: PUBLIC(
    'answers for the session cookie that is sent, and for no cookie with "no session"',
  ),
  signOut: PUBLIC('ends the session whose cookie is sent'),
  listIdentityConnections: LIST,
  createIdentityConnection: S({
    list: true,
    body: (i) => ({
      name: `fresh-${i.tag} provider`,
      issuer: `https://login-${i.tag.toLowerCase()}.example.com`,
      clientId: 'krama-web',
      clientAuth: 'client_secret_basic',
      clientSecret: `s-${i.tag}-0123456789`,
      allowedDomains: [`${i.tag.toLowerCase()}-new.example.net`],
      defaultRole: 'viewer',
    }),
    own: [201],
  }),
  getIdentityConnection: S(),
  updateIdentityConnection: S({ body: () => ({ name: 'renamed' }) }),
  deleteIdentityConnection: S(),
  listMembers: BY(
    'identity-contract.ts: the directory lists only the people of the organisation asked for; sign-in.test.ts: the route answers for the caller`s own organisation',
  ),
  updateMember: BY(
    'sign-in.test.ts: only a person among the caller`s own organisation`s members can be changed; any other is 404',
  ),
  // Runners (ADR-0038): the list and the one runner are the organisation's; an administrator sees all of its runners.
  listRunners: LIST,
  getRunner: S(),
  updateRunner: S({ body: () => ({ name: 'Renamed machine' }) }),
  revokeRunner: S({ own: [200] }),
  getSystemHealth: LIST,
  // The machine is registered and not connected, which is the answer for its own organisation: 409, and nothing is asked.
  checkSystemHealth: S({ body: (i) => ({ machineId: i.runner }), own: [409] }),
  getRunnerSettings: LIST,
  getRunnerRollout: ORGLESS(
    'the deployment`s rollout is one for the whole server; the only organisation data in it is the count of its own runners by version',
  ),
  updateRunnerRollout: BY(
    'runner-updates-api.test.ts: only a platform administrator changes the deployment`s rollout',
  ),
  updateRunnerSettings: S({ list: true, body: () => ({ attachRole: 'operator' }) }),
  listEnrolmentTokens: LIST,
  // Off until the organisation turns enrolment on, which is the answer for its own data: 409, and nothing is made.
  createEnrolmentToken: S({ list: true, body: () => ({}), own: [409] }),
  revokeEnrolmentToken: BY(
    'runners-api.test.ts: an administrator of another organisation is told the token does not exist, and it stays usable',
  ),
  // Secrets (ADR-0036): names and notes of the organisation's own; a value is never in an answer.
  listOrgSecrets: LIST,
  createOrgSecret: S({
    list: true,
    body: (i) => ({ name: `fresh-${i.tag}-key`, kind: 'other', value: `v-${i.tag}-fresh` }),
    own: [201],
  }),
  getOrgSecret: S(),
  updateOrgSecret: S({ body: () => ({ description: 'renamed' }) }),
  testOrgSecret: S({ own: [200] }),
  deleteOrgSecret: S({ own: [204] }),
  getOrgSecretSettings: LIST,
  updateOrgSecretSettings: S({ list: true, body: () => ({ backend: 'internal' }) }),
  // Events
  streamEvents: BY('events: pages, topics and tickets'),
  createEventTicket: BY('events: pages, topics and tickets'),
  // Runs
  createRun: S({
    list: true,
    refs: true,
    cross: 422, // the project does not exist
    body: (i) => ({
      packId: DEMO_PACK.id,
      projectId: i.project,
      input: { text: `fresh run ${i.tag}` },
    }),
    own: [201],
  }),
  listRuns: LIST,
  getRun: S(),
  patchRun: S({ body: () => ({ title: 'renamed' }) }),
  pauseRun: S(),
  // The orchestrator runner acts in the built-in organisation only (compose.ts), so it does not find another one's run.
  resumeRun: S({ own: [200, 404] }),
  followUpRun: S({ body: () => ({ text: 'and make the title bigger' }), own: [404, 409] }),
  stopRun: S(),
  restartPhase: NI,
  forkRun: NI,
  estimateRun: S({
    list: true,
    refs: true,
    body: (i) => ({ packId: i.pack, input: { text: 'x' } }),
    own: [200],
  }),
  listPhases: S(),
  getPhase: S(),
  listSteps: S(),
  listRunMessages: S(),
  listActivity: S(),
  getTrace: NI,
  getRunCost: S(),
  getRunMemory: NI,
  streamRunEvents: S(),
  listFindings: NI,
  listWorkspaces: S(),
  getWorkspaceTree: S(),
  getWorkspaceFile: S({ query: 'path=f.txt' }),
  getWorkspaceGitStatus: S({ own: [200, 409, 422] }),
  getWorkspaceDiff: S({ own: [200, 409, 422] }),
  listRunArtifacts: S(),
  // Artifacts
  listArtifacts: NI,
  uploadArtifact: BY('uploads: an upload lands in the uploader`s organisation only'),
  getArtifact: S(),
  getArtifactContent: S(),
  getArtifactRendition: NI,
  listArtifactVersions: S(),
  getArtifactDiff: NI,
  getArtifactLineage: NI,
  setArtifactStatus: NI,
  // Decisions
  listDecisions: LIST,
  getDecision: S(),
  // `stopRun` of the same sweep has ended the run and withdrawn its decision by then.
  resolveDecision: S({ body: () => ONE_OP, own: [200, 409] }),
  // Like `resolveDecision`: the decision may have been withdrawn by an earlier route of the sweep.
  deferDecision: S({
    body: () => ({ until: new Date(Date.now() + 3_600_000).toISOString() }),
    own: [200, 409],
  }),
  reassignDecision: S({ body: () => ({ users: ['u_someone'] }), own: [200, 409] }),
  listRunDecisions: S(),
  // Packs
  listPacks: LIST,
  getPack: S(),
  previewPack: BY('operations: previews run in the caller`s organisation'),
  installPack: S({
    list: true,
    refs: true,
    cross: 409,
    body: (i) => ({
      previewId: i.previewId,
      manifestDigest: i.manifestDigest,
      consent: i.consent,
    }),
    // Own: the preview of this organisation has `gamma` ready to install.
    own: [201],
    slow: true,
    headers: { 'idempotency-key': 'k-install' },
  }),
  previewPackUpdate: S({ body: () => ({}), cross: 202 }),
  updatePack: S({
    body: (i) => ({ previewId: i.previewId, manifestDigest: i.manifestDigest, consent: i.consent }),
    own: [200, 404, 409, 422],
  }),
  rollbackPack: S({ body: () => ({ sha: '0'.repeat(40) }), own: [200, 404, 409, 422] }),
  disablePack: S(),
  enablePack: S(),
  uninstallPack: S(),
  getPackSandbox: S(),
  setPackSandbox: S({ body: () => ({ setting: 'on' }) }),
  getPackManifest: S(),
  getPackFiles: S(),
  listPackVersions: S(),
  listPackRuns: S(),
  getPackInputsSchema: S(),
  // Agent definitions
  listAgentDefinitions: LIST,
  getAgentDefinition: S(),
  previewAgentDefinition: BY('operations: previews run in the caller`s organisation'),
  installAgentDefinition: S({
    list: true,
    refs: true,
    cross: 409,
    body: (i) => ({
      previewId: i.agentPreviewId,
      manifestDigest: i.agentManifestDigest,
      consent: i.agentConsent,
    }),
    own: [201],
    slow: true,
    headers: { 'idempotency-key': 'k-install-agent' },
  }),
  previewAgentDefinitionUpdate: S({ body: () => ({}), cross: 202 }),
  updateAgentDefinition: S({
    body: (i) => ({
      previewId: i.agentPreviewId,
      manifestDigest: i.agentManifestDigest,
      consent: i.agentConsent,
    }),
    own: [200, 404, 409, 422],
  }),
  rollbackAgentDefinition: S({ body: () => ({ sha: '0'.repeat(40) }), own: [200, 404, 409, 422] }),
  listAgentDefinitionVersions: S(),
  uninstallAgentDefinition: S(),
  listMcpServers: NI,
  // Projects
  listProjects: LIST,
  createProject: S({
    list: true,
    refs: true,
    cross: 422,
    body: (i) => ({ name: `fresh-${i.tag} project`, defaultPackId: i.pack }),
    own: [201],
  }),
  getProject: S(),
  patchProject: S({ body: () => ({ description: 'changed' }) }),
  deleteProject: NI,
  // Backends: the catalogue of the platform
  listBackends: ORGLESS('the platform`s backend catalogue: the same for every organisation'),
  getBackend: ORGLESS('the platform`s backend catalogue: the same for every organisation'),
  // The path names a backend of the platform. The answer is of the organisation: its machines, and the account they use.
  getBackendModels: LIST,
  refreshBackendModels: LIST,
  checkBackend: ORGLESS('a check of the platform`s own backend binaries: no organisation data'),
  // Agents: running processes
  listAgents: LIST,
  spawnAgent: NI,
  getAgent: S(),
  stopAgent: S(),
  restartAgent: S({ slow: true }),
  getAgentHealth: S(),
  getAgentCard: NI,
  sendAgentMessage: NI,
  streamAgentMessage: NI,
  listAgentSessions: NI,
  matchAgents: S({ list: true, body: () => ({ capabilities: ['reviewer'] }), own: [200] }),
  getFleetCapacity: LIST,
  // Memory
  listMemoryRecords: NI,
  createMemoryRecord: NI,
  getMemoryRecord: NI,
  patchMemoryRecord: NI,
  expireMemoryRecord: NI,
  forgetMemoryRecord: NI,
  listMemoryScopes: NI,
  exportMemory: NI,
  importMemory: NI,
  consolidateMemory: NI,
  listMemoryProposals: NI,
  // Skills
  listSkills: NI,
  getSkill: NI,
  validateSkill: NI,
  // Schedules and triggers
  listSchedules: LIST,
  createSchedule: S({
    list: true,
    refs: true,
    body: (i) => ({
      ...scheduleDraft(i.tag),
      name: `fresh-${i.tag} schedule`,
      pack: { id: i.pack, pin: 'latest' },
    }),
    own: [201],
    headers: { 'idempotency-key': 'k-schedule' },
  }),
  getSchedule: S(),
  patchSchedule: S({ body: () => ({ name: 'renamed' }) }),
  deleteSchedule: S(),
  pauseSchedule: S(),
  resumeSchedule: S(),
  fireSchedule: S({ own: [201, 200, 202, 409] }),
  listScheduleRuns: S(),
  previewSchedule: S({ list: true, body: () => scheduleDraft('P'), own: [200] }),
  receiveWebhook: BY('webhooks: a schedule of another organisation cannot be fired'),
  // Policy
  listSources: NI,
  listPermissions: NI,
  revokePermission: NI,
  listBudgets: NI,
  putBudget: NI,
  getUsage: NI,
  listAudit: LIST,
  listAllowedBackends: NI,
  // Transcript
  listTranscript: S(),
  getTranscriptBlob: S(),
  verifyTranscript: S(),
  exportTranscript: S(),
  // The bundle is made from the acting organisation's own control chain; it lists like `listAudit`.
  exportAudit: LIST,
  verifyAuditBundle: BY(
    'audit bundles: a bundle is matched only against the acting organisation`s own runs and chain',
  ),
  // Workspace changes
  listRunChanges: S(),
  getRunChangeContent: S(),
};

/** The route of an operation id. */
const byOp = new Map(ROUTES.map((r) => [r.operationId, r]));

function scheduleDraft(tag: string) {
  return {
    name: `mark-${tag} schedule`,
    pack: { id: DEMO_PACK.id, pin: 'latest' },
    trigger: { type: 'interval', everySeconds: 3600 },
    input: { text: `scheduled ${tag}` },
    policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
    budget: { perRun: { amount: 5, currency: 'USD' } },
  };
}

// ---- The dataset ------------------------------------------------------------------------------------------------

/** The things one organisation holds, by id; `marks` are strings that must never appear in the other's answers. */
interface Ids {
  org: OrgId;
  /** `A` or `B`: part of every text this organisation's data carries. */
  tag: string;
  run: string;
  phase: string;
  runStatus: string;
  artifact: string;
  blob: string;
  decision: string;
  pack: string;
  agentDef: string;
  project: string;
  agent: string;
  schedule: string;
  operation: string;
  /** The one made through the server of the person in both organisations (an operation lives in its server). */
  abOperation: string;
  connection: string;
  /** A runner of this organisation (ADR-0038). */
  runner: string;
  /** A secret of this organisation (ADR-0036); its value is a mark too, and no answer may carry it. */
  secret: string;
  previewId: string;
  manifestDigest: string;
  agentPreviewId: string;
  agentManifestDigest: string;
  consent: { granted: string[]; declined: string[] };
  agentConsent: { granted: string[]; declined: string[] };
  marks: string[];
}

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama iso '));
  dirs.push(d);
  return d;
};

async function remote() {
  const base = tmp();
  const url = join(base, 'remote.git');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  await git.run(['init', '-q', '--bare', '-b', 'main', url]);
  await git.run(['init', '-q', '-b', 'main'], { cwd: work });
  return {
    url,
    async commit(files: Record<string, string>) {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(join(work, f, '..'), { recursive: true });
        writeFileSync(join(work, f), text);
      }
      await git.run(['add', '-A'], { cwd: work });
      await git.run(['commit', '-q', '-m', 'change'], { cwd: work, env: ident });
      await git.run(['push', '-q', url, 'main'], { cwd: work });
    },
  };
}
const agentConfig = (name: string) =>
  JSON.stringify({
    agentCard: {
      name,
      description: `The ${name}`,
      skills: [{ id: name, name, description: `Does the ${name}'s work` }],
    },
    claude: { model: 'm' },
  });
const packText = (name: string, agentsUrl: string) => `
name: ${name}
version: 0.1.0
description: A pack called ${name}.
engine: ">=0.1.0"
orchestrator: planner
agents:
  planner:
    git: "${slash(agentsUrl)}@main#agents/planner"
`;

let home: string;
let krama: Krama;
let repo: Awaited<ReturnType<typeof remote>>;
const apps: Record<string, FastifyInstance> = {};
const ids: Record<'A' | 'B', Ids> = {} as never;

const principals: Record<string, Principal> = {
  a: {
    id: 'u_a',
    name: 'Ann of A',
    memberships: [{ orgId: ORG_A, roles: ['admin'] }],
    permissions: [],
  },
  b: {
    id: 'u_b',
    name: 'Bob of B',
    memberships: [{ orgId: ORG_B, roles: ['admin'] }],
    permissions: [],
  },
  // Admin of one and viewer in the other: the role that counts is the one in the organisation acted in.
  mixed: {
    id: 'u_mixed',
    name: 'Di of both',
    memberships: [
      { orgId: ORG_A, roles: ['admin'] },
      { orgId: ORG_B, roles: ['viewer'] },
    ],
    permissions: [],
  },
  // One person in both organisations: the only way to hold both at once is `X-Krama-Org`.
  ab: {
    id: 'u_ab',
    name: 'Cy of both',
    memberships: [
      { orgId: ORG_A, roles: ['admin'] },
      { orgId: ORG_B, roles: ['admin'] },
    ],
    permissions: [],
  },
};

const call = (
  who: string,
  method: string,
  path: string,
  o: { body?: unknown; headers?: Record<string, string>; org?: string } = {},
) =>
  apps[who]!.inject({
    method: method as 'GET',
    url: `${V1}${path}`,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(o.org ? { 'x-krama-org': o.org } : {}),
      ...(o.headers ?? {}),
    },
    ...(o.body !== undefined ? { payload: o.body as object } : {}),
  });

async function finished(who: string, org: string, id: string) {
  // By the clock, with room for a slow CI machine; the hook that seeds with this has 180 s.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const cur = operation.parse((await call(who, 'GET', `/operations/${id}`, { org })).json());
    if (cur.status === 'succeeded' || cur.status === 'failed') return cur;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the operation did not finish');
}

/** Previews a pack or agent, waits for it, and returns what installing it needs. */
async function preview(who: string, org: string, path: string, body: object) {
  const res = await call(who, 'POST', path, { org, body });
  expect(res.statusCode, res.body).toBe(202);
  const op = await finished(who, org, (res.json() as { id: string }).id);
  expect(op.status, JSON.stringify(op.error)).toBe('succeeded');
  const r = op.result as {
    previewId: string;
    manifestDigest: string;
    permissions: { id: string }[];
  };
  return {
    operation: op.id,
    previewId: r.previewId,
    manifestDigest: r.manifestDigest,
    consent: { granted: r.permissions.map((p) => p.id), declined: [] as string[] },
  };
}

async function seed(tag: 'A' | 'B'): Promise<Ids> {
  const org = tag === 'A' ? ORG_A : ORG_B;
  const who = tag === 'A' ? 'a' : 'b';
  const lower = tag.toLowerCase();
  const sub = (p: string) => `${p}${lower}`;
  const ok = async (res: Awaited<ReturnType<typeof call>>, status: number) => {
    expect(res.statusCode, res.body).toBe(status);
    return res.json() as { id: string };
  };

  // Packs and agents installed from git, into this organisation's own registry.
  const pk = await preview(who, org, '/packs/preview', {
    source: { url: repo.url, ref: 'main', path: sub('pk') },
  });
  const installed = await ok(
    await call(who, 'POST', '/packs', {
      body: {
        previewId: pk.previewId,
        manifestDigest: pk.manifestDigest,
        consent: pk.consent,
      },
      headers: { 'idempotency-key': `seed-${tag}` },
    }),
    201,
  );
  const agentDef = `ra${lower}/default`;
  const ag = await preview(who, org, '/agent-definitions/preview', {
    id: agentDef,
    source: { url: repo.url, ref: 'main', path: sub('ag') },
  });
  const agentInstalled = await call(who, 'POST', '/agent-definitions', {
    body: {
      previewId: ag.previewId,
      manifestDigest: ag.manifestDigest,
      consent: ag.consent,
    },
    headers: { 'idempotency-key': `seed-ag-${tag}` },
  });
  expect(agentInstalled.statusCode, agentInstalled.body).toBe(201);
  // A second preview, not installed: its id is a thing of this organisation that the other must not be able to use.
  const spareAgent = await preview(who, org, '/agent-definitions/preview', {
    id: `sp${lower}/default`,
    source: { url: repo.url, ref: 'main', path: sub('ag') },
  });

  const project = await ok(
    await call(who, 'POST', '/projects', { body: { name: `mark-${tag} project` } }),
    201,
  );
  const run = await ok(
    await call(who, 'POST', '/runs', {
      body: { packId: DEMO_PACK.id, projectId: project.id, input: { text: `mark-${tag} run` } },
    }),
    201,
  );
  await krama.forOrg(org).runs.plan(run.id as never);
  const phases = (await call(who, 'GET', `/runs/${run.id}/phases`)).json() as {
    items: { id: string }[];
  };

  // Files of the run's workspace.
  const wsDir = join(krama.workspaceRoot, 'runs', run.id, 'shared');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'f.txt'), `mark-${tag} workspace file`);

  const artifact = await krama.forOrg(org).ports.artifacts.put({
    runId: run.id as never,
    name: `mark-${tag}-notes.md`,
    type: 'doc',
    mediaType: 'text/markdown',
    producer: { type: 'user', id: 'u_x' },
    bytes: new TextEncoder().encode(`only ${tag} has these notes`),
  });

  const t = krama.transcripts.forOrg(org);
  const actor = { type: 'user', id: 'u_x' } as const;
  await t.record({
    runId: run.id,
    actor,
    kind: 'message.user',
    source: 'api',
    sourceEventId: 'm1',
    payload: { text: `mark-${tag} says this` },
  });
  await t.record({
    runId: run.id,
    actor,
    kind: 'message.agent',
    source: 'api',
    sourceEventId: 'm2',
    payload: { text: `${tag}`.repeat(40_000) },
  });
  await t.closeRun(run.id);
  const transcript = (await call(who, 'GET', `/runs/${run.id}/transcript`)).json() as {
    items: { blob?: { sha256: string } }[];
  };
  const blob = transcript.items.find((r) => r.blob)!.blob!.sha256;
  // A turn's changes that names that body as the content of a file: its content is readable through the run that names it.
  await t.record({
    runId: run.id,
    actor,
    kind: 'workspace.changes',
    source: 'system',
    sourceEventId: 'chg1',
    payload: {
      runId: run.id,
      agentInstanceId: actor.id,
      workspaceId: 'shared',
      turn: {
        turnId: 'trn_isolation01',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        endedBy: 'task_state',
      },
      method: 'snapshot',
      files: [
        { path: `${tag}.txt`, change: 'added', binary: false, body: { sha256: blob, size: 1 } },
      ],
      omittedFiles: 0,
      limits: { maxFileBytes: 1024 },
    },
  });

  const decision = await krama.forOrg(org).decisions.request({
    decision: {
      id: krama.ports.ids.next('dec'),
      kind: 'approval',
      runId: run.id as `run_${string}`,
      title: `mark-${tag} decision`,
      question: 'Ship it?',
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      createdAt: new Date().toISOString(),
      links: {},
    },
  });

  const schedule = await ok(
    await call(who, 'POST', '/schedules', {
      body: scheduleDraft(tag),
      headers: { 'idempotency-key': `seed-sch-${tag}` },
    }),
    201,
  );

  // An operation of this organisation's own admin, and one of the person who belongs to both, acting in this one.
  // The preview that stays uninstalled is also the operation of this organisation's own admin.
  const spare = await preview(who, org, '/packs/preview', {
    source: { url: repo.url, ref: 'main', path: sub('sp') },
  });
  const op = spare;
  // The person in both has an operation too; it need not do anything (a source that is not there fails at once).
  const abStart = await call('ab', 'POST', '/packs/preview', {
    org,
    body: { source: { url: join(home, 'nowhere.git') } },
  });
  expect(abStart.statusCode).toBe(202);
  const abOp = { operation: (abStart.json() as { id: string }).id };
  await finished('ab', org, abOp.operation);

  const connection = await ok(
    await call(who, 'POST', '/identity/connections', {
      body: {
        name: `mark-${tag} provider`,
        issuer: `https://login-${lower}.example.com`,
        clientId: 'krama-web',
        clientAuth: 'client_secret_basic',
        clientSecret: `secret-${tag}-0123456789`,
        allowedDomains: [`${lower}.example.net`],
        defaultRole: 'viewer',
      },
    }),
    201,
  );

  // A process of an agent working on the run.
  const agent = await krama.runtime.spawn({
    orgId: org,
    definition: DEMO_DEFINITIONS[1]!.definition,
    workspace: { mode: 'isolated', key: `iso-${tag}` },
    assignment: { runId: run.id as never },
  });

  await krama.forOrg(org).ports.events.append({
    type: 'run.created',
    subject: { type: 'run', id: `run_secret${tag}` },
    runId: `run_secret${tag}` as never,
    data: {},
  });

  // A runner an administrator of this organisation attached: only its own organisation may see or end it.
  const runner = `rnr_iso${tag}`;
  await krama.identity.runners.forOrg(org).put({
    id: runner,
    orgId: org,
    name: `mark-${tag} laptop`,
    kind: 'client',
    status: 'active',
    attachedVia: 'browser',
    ownerId: 'u_x',
    key: {
      thumbprint: `thumb${tag}`,
      jwk: { kty: 'OKP', crv: 'Ed25519', x: `x${tag}` },
      alg: 'EdDSA',
      addedAt: '2026-12-16T00:00:00.000Z',
    },
    createdAt: '2026-12-16T00:00:00.000Z',
    attachedAt: '2026-12-16T00:00:00.000Z',
  });

  const secret = `mark-${tag}-key`;
  await krama.orgSecrets.create(
    org,
    { id: 'u_x', name: 'x', memberships: [], permissions: [] },
    { name: secret, kind: 'apiKey', value: `sk-mark-${tag}-value` },
  );

  const out: Ids = {
    org,
    tag,
    run: run.id,
    phase: phases.items[0]?.id ?? 'phase_none',
    runStatus: ((await call(who, 'GET', `/runs/${run.id}`)).json() as { status: string }).status,
    artifact: artifact.id,
    blob,
    decision: decision.id,
    pack: installed.id,
    agentDef,
    project: project.id,
    agent: agent.id,
    schedule: schedule.id,
    operation: op.operation,
    abOperation: abOp.operation,
    connection: connection.id,
    runner,
    secret,
    previewId: spare.previewId,
    manifestDigest: spare.manifestDigest,
    agentPreviewId: spareAgent.previewId,
    agentManifestDigest: spareAgent.manifestDigest,
    consent: spare.consent,
    agentConsent: spareAgent.consent,
    marks: [],
  };
  out.marks = [
    `mark-${tag}`,
    `${tag} has these notes`,
    `run_secret${tag}`,
    out.run,
    out.artifact,
    out.decision,
    out.pack,
    agentDef,
    out.project,
    out.agent,
    out.schedule,
    out.connection,
    out.runner,
    out.secret,
    `sk-mark-${tag}-value`,
    out.operation,
    out.abOperation,
    out.blob,
    spare.previewId,
  ];
  return out;
}

beforeAll(async () => {
  if (!hasGit) return;
  repo = await remote();
  const files: Record<string, string> = {};
  // The packs name the agents' repository, which is this one: filled in with a second commit.
  files['agents/planner/config.json'] = agentConfig('planner');
  for (const t of ['a', 'b']) {
    files[`pk${t}/krama-pack.yaml`] = packText(`pack${t}`, 'AGENTS');
    files[`sp${t}/krama-pack.yaml`] = packText(`spare${t}`, 'AGENTS');
    files[`ag${t}/config.json`] = agentConfig(`reviewer${t}`);
  }
  await repo.commit(files);
  const again: Record<string, string> = {};
  for (const t of ['a', 'b']) {
    again[`pk${t}/krama-pack.yaml`] = packText(`pack${t}`, repo.url);
    again[`sp${t}/krama-pack.yaml`] = packText(`spare${t}`, repo.url);
  }
  await repo.commit(again);

  home = tmp();
  const backends = BackendRegistry.withBuiltins();
  backends.register(DEMO_BACKEND, 'user');
  krama = await createKrama({
    home,
    packs: [DEMO_PACK],
    definitions: DEMO_DEFINITIONS,
    backends,
    engineVersion: '0.3.0',
    sources: { git },
    // The scripted demo agent, built with the server, stands for an agent process.
    resolveCommand: () => ({ command: process.execPath, args: [DEMO_AGENT] }),
    tickMs: 3_600_000, // the timer loop never wakes by itself here
    inProcessOrgs: [ORG_A, ORG_B],
    // A server with several organisations is shared: its own runner uses no subscription login, so the orchestrator is the
    // scripted demo agent rather than the default Claude one.
    policy: {
      defaultOrchestrator: { definitionId: 'orchestrator/default', backend: 'a2a-demo' },
    },
  });
  await krama.orgs.add({ id: ORG_A, name: 'A', createdAt: '2026-12-16T00:00:00.000Z' });
  await krama.orgs.add({ id: ORG_B, name: 'B', createdAt: '2026-12-16T00:00:01.000Z' });
  // With a public URL the server has runner identity, so the runner routes are real.
  const config = loadConfig({
    argv: [
      '--home',
      home,
      '--token',
      TOKEN,
      '--port',
      '0',
      '--public-url',
      'https://krama.example',
    ],
    env: {},
  });
  for (const [name, principal] of Object.entries(principals)) {
    apps[name] = await buildApi({
      krama,
      config,
      validateResponses: true,
      autoStartRuns: false,
      principal,
    });
    await apps[name]!.ready();
  }
  [ids.A, ids.B] = await Promise.all([seed('A'), seed('B')]);
}, 180_000);

afterAll(async () => {
  for (const a of Object.values(apps)) await a.close();
  await krama?.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

// ---- Calling a route ----------------------------------------------------------------------------------------------

const enc = encodeURIComponent;

/** The path of a route with its parameters filled from the ids of one organisation. */
function fill(r: RouteDef, i: Ids): string {
  const seg = r.path.split('/')[1]!;
  const main: Record<string, string> = {
    runs: i.run,
    artifacts: i.artifact,
    decisions: i.decision,
    packs: i.pack,
    'agent-definitions': enc(i.agentDef),
    projects: i.project,
    agents: i.agent,
    schedules: i.schedule,
    operations: i.operation,
    identity: i.connection,
    runners: i.runner,
    memory: 'mem_x',
    permissions: 'perm_x',
    backends: DEMO_BACKEND.id,
    skills: 'skill_x',
    budgets: i.project,
    triggers: i.schedule,
  };
  return r.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    switch (name) {
      case 'id':
        return main[seg] ?? 'x';
      case 'phaseId':
        return i.phase;
      case 'wid':
        return 'shared';
      case 'mid':
        return 'msg_x';
      case 'name':
        return i.secret;
      case 'sha256':
        return i.blob;
      case 'kind':
        return 'text';
      case 'scopeType':
        return 'project';
      case 'token':
        return i.schedule;
      case 'orgId':
        return i.org;
      default:
        return 'x';
    }
  });
}

interface Shot {
  status: number;
  body: string;
  /** What the request said: its address and body. */
  sent: string;
}

/** Calls a scoped route as `who` (acting in `org`, when given) against the ids `i`. */
async function hit(
  who: string,
  r: RouteDef,
  spec: Spec,
  i: Ids,
  o: { org?: string; etag?: string } = {},
): Promise<Shot> {
  const query = [spec.query, r.stream ? 'after=0' : undefined].filter(Boolean).join('&');
  const headers: Record<string, string> = { ...(spec.headers ?? {}) };
  if (r.stream) headers['accept'] = 'application/json';
  if (r.ifMatch) headers['if-match'] = o.etag ?? '"v1"';
  if (r.idempotent && !headers['idempotency-key'])
    headers['idempotency-key'] = `k-${r.operationId}-${Math.random()}`;
  const body = spec.body ? spec.body(i) : r.method === 'GET' ? undefined : r.body ? {} : undefined;
  // An operation is kept by the server that started it: the person in both organisations reads their own.
  const url = `${fill(r, who === 'ab' ? { ...i, operation: i.abOperation } : i)}${query ? `?${query}` : ''}`;
  const res = await call(who, r.method, url, {
    ...(body !== undefined ? { body } : {}),
    headers,
    ...(o.org ? { org: o.org } : {}),
  });
  return {
    status: res.statusCode,
    body: res.body,
    sent: `${decodeURIComponent(url)} ${JSON.stringify(body ?? '')}`,
  };
}

const scoped = (): [RouteDef, Spec][] =>
  ROUTES.flatMap((r) => {
    const e = CLASSIFIED[r.operationId];
    return e?.kind === 'scoped' ? [[r, e.spec ?? {}] as [RouteDef, Spec]] : [];
  });

/** The other organisation's marks in an answer, except those the request itself named (an error says which id it did not find). */
const leaked = (shot: Shot, other: Ids): string[] =>
  other.marks.filter((m) => shot.body.includes(m) && !shot.sent.includes(m));

// ---- The tests ----------------------------------------------------------------------------------------------------

describe.skipIf(!hasGit)('every route keeps organisations apart', () => {
  it('has a classification for every route, and none for a route that is gone', () => {
    const unlisted = ROUTES.filter((r) => !CLASSIFIED[r.operationId]).map(
      (r) => `${r.method} ${r.path} (${r.operationId})`,
    );
    const stale = Object.keys(CLASSIFIED).filter((k) => !byOp.has(k));
    expect({ unlisted, stale }).toEqual({ unlisted: [], stale: [] });
  });

  it('answers 501 for every route classified as unimplemented, until it ships', async () => {
    const wrong: string[] = [];
    for (const r of ROUTES) {
      if (CLASSIFIED[r.operationId]?.kind !== 'unimplemented') continue;
      const res = await hit('a', r, {}, ids.A);
      // A route that is not there yet may still refuse a malformed request first; what it must not do is work.
      if (res.status !== 501 && res.status !== 422 && res.status !== 404)
        wrong.push(`${r.operationId}: ${res.status}`);
      if (res.status === 200 || res.status === 201)
        wrong.push(`${r.operationId} works now: classify it`);
    }
    expect(wrong).toEqual([]);
  });

  it('refuses the other organisation`s things on every route, to every caller', async () => {
    const wrong: string[] = [];
    // Who calls, in which organisation, against whose ids.
    const cases: [string, string | undefined, Ids][] = [
      ['a', undefined, ids.B],
      ['b', undefined, ids.A],
      ['ab', ORG_A, ids.B],
      ['ab', ORG_B, ids.A],
    ];
    for (const [r, spec] of scoped()) {
      if (spec.list && !spec.refs) continue; // nothing to name: the lists are swept below
      for (const [who, org, target] of cases) {
        const shot = await hit(who, r, spec, target, org ? { org } : {});
        const want = spec.cross ?? 404;
        const seen = leaked(shot, target);
        if (shot.status !== want || seen.length)
          wrong.push(
            `${who}${org ? `@${org}` : ''} ${r.method} ${r.path}: ${shot.status} (wanted ${want})` +
              (seen.length ? ` leaks ${seen.join(', ')}` : '') +
              ` ${shot.body.slice(0, 120)}`,
          );
      }
    }
    expect(wrong).toEqual([]);
  });

  it('shows nothing of the other organisation in any list, and the other organisation`s data is untouched', async () => {
    const wrong: string[] = [];
    for (const [who, own, other] of [
      ['a', ids.A, ids.B],
      ['b', ids.B, ids.A],
      ['ab', ids.A, ids.B],
    ] as const) {
      const org = who === 'ab' ? own.org : undefined;
      for (const [r, spec] of scoped()) {
        if (r.method !== 'GET' || !spec.list) continue;
        const shot = await hit(who, r, spec, own, org ? { org } : {});
        const seen = leaked(shot, other);
        if (shot.status !== 200 || seen.length)
          wrong.push(
            `${who} ${r.path}: ${shot.status}${seen.length ? ` leaks ${seen.join(', ')}` : ''}`,
          );
      }
    }
    // The ids the other organisation holds are all still there, unchanged by the attempts above.
    for (const [who, i] of [
      ['a', ids.A],
      ['b', ids.B],
    ] as const) {
      for (const path of [
        `/runs/${i.run}`,
        `/artifacts/${i.artifact}`,
        `/decisions/${i.decision}`,
        `/packs/${i.pack}`,
        `/projects/${i.project}`,
        `/schedules/${i.schedule}`,
        `/agent-definitions/${enc(i.agentDef)}`,
        `/identity/connections/${i.connection}`,
        `/runners/${i.runner}`,
      ]) {
        const res = await call(who, 'GET', path);
        if (res.statusCode !== 200) wrong.push(`${who} lost ${path}: ${res.statusCode}`);
      }
      const run = (await call(who, 'GET', `/runs/${i.run}`)).json() as { status: string };
      if (run.status !== i.runStatus) wrong.push(`${who} run changed to ${run.status}`);
      const decision = (await call(who, 'GET', `/decisions/${i.decision}`)).json() as {
        status: string;
      };
      if (decision.status !== 'pending') wrong.push(`${who} decision is ${decision.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('works for a caller`s own data on every route', async () => {
    const wrong: string[] = [];
    const order = (r: RouteDef) => (r.method === 'GET' ? 0 : r.method === 'DELETE' ? 2 : 1);
    const routes = scoped()
      .filter(([r, s]) => !(s.list && !s.body && r.method === 'GET') && (SLOW || !s.slow))
      .sort((x, y) => order(x[0]) - order(y[0]));
    for (const [who, own, other] of [
      ['a', ids.A, ids.B],
      ['b', ids.B, ids.A],
    ] as const) {
      for (const [r, spec] of routes) {
        let etag: string | undefined;
        if (r.ifMatch) {
          const g = await call(who, 'GET', fill(r, own));
          etag = g.headers['etag'] as string | undefined;
        }
        const shot = await hit(who, r, spec, own, etag ? { etag } : {});
        const ok = spec.own
          ? spec.own.includes(shot.status)
          : r.method === 'GET'
            ? shot.status === 200
            : shot.status >= 200 && shot.status < 300;
        const seen = leaked(shot, other);
        if (!ok || seen.length)
          wrong.push(
            `${who} ${r.method} ${r.path}: ${shot.status}${seen.length ? ` leaks ${seen.join(', ')}` : ''} ${shot.body.slice(0, 160)}`,
          );
      }
    }
    expect(wrong).toEqual([]);
  });
  it('refuses an organisation the caller is not a member of, on every route, and uses the role of the one acted in', async () => {
    const wrong: string[] = [];
    for (const r of ROUTES) {
      if (r.perm === 'public') continue;
      const spec = (CLASSIFIED[r.operationId] as { spec?: Spec }).spec ?? {};
      for (const org of [ORG_B, ORG_NONE]) {
        // `a` belongs to A only. The request is well formed; the organisation is what is wrong with it.
        const shot = await hit('a', r, spec, ids.A, { org });
        if (shot.status !== 403) wrong.push(`a@${org} ${r.method} ${r.path}: ${shot.status}`);
      }
      const own = await hit('a', r, spec, ids.A, { org: ORG_A });
      if (own.status === 403) wrong.push(`a@own ${r.method} ${r.path}: refused`);
    }
    expect(wrong).toEqual([]);

    // Who is acting where: the first organisation by default, the named one when it is the caller's.
    const me = async (who: string, org?: string) => call(who, 'GET', '/me', org ? { org } : {});
    expect((await me('ab')).json()).toMatchObject({ orgId: ORG_A });
    expect((await me('ab', ORG_B)).json()).toMatchObject({ orgId: ORG_B, roles: ['admin'] });
    expect((await me('mixed', ORG_B)).json()).toMatchObject({ orgId: ORG_B, roles: ['viewer'] });
    expect((await me('a')).json()).toMatchObject({
      organizations: [{ orgId: ORG_A, roles: ['admin'] }],
    });
    expect(JSON.stringify((await me('a')).json())).not.toContain(ORG_B);
    expect((await me('a', ORG_B)).statusCode).toBe(403);
    expect((await me('b', ORG_A)).statusCode).toBe(403);

    // A viewer of B reads B and changes nothing there; the same person is an admin of A.
    expect((await call('mixed', 'GET', `/runs/${ids.B.run}`, { org: ORG_B })).statusCode).toBe(200);
    expect(
      (await call('mixed', 'POST', `/runs/${ids.B.run}/pause`, { org: ORG_B })).statusCode,
    ).toBe(403);
    expect(
      (await call('mixed', 'DELETE', `/schedules/${ids.B.schedule}`, { org: ORG_B })).statusCode,
    ).toBe(403);
    expect((await call('mixed', 'GET', `/runs/${ids.A.run}`, { org: ORG_B })).statusCode).toBe(404);
    expect((await call('mixed', 'GET', `/runs/${ids.B.run}`, { org: ORG_A })).statusCode).toBe(404);
    expect((await call('mixed', 'GET', `/runs/${ids.A.run}`)).statusCode).toBe(200);
  });

  it('keeps events and tickets apart', async () => {
    const page = async (
      who: string,
      o: { org?: string; topics?: string; ticket?: string } = {},
    ) => {
      const q = new URLSearchParams({ after: '0' });
      if (o.topics) q.set('topics', o.topics);
      if (o.ticket) q.set('ticket', o.ticket);
      return apps[who]!.inject({
        method: 'GET',
        url: `${V1}/events?${q}`,
        headers: {
          accept: 'application/json',
          ...(o.ticket ? {} : { authorization: `Bearer ${TOKEN}` }),
          ...(o.org ? { 'x-krama-org': o.org } : {}),
        },
      });
    };
    const ticket = async (who: string, org?: string) =>
      (
        (await call(who, 'POST', '/events/tickets', org ? { org } : {})).json() as {
          ticket: string;
        }
      ).ticket;

    // Each organisation's log holds its own events.
    const a = await page('a');
    expect(a.body).toContain('run_secretA');
    expect(a.body).not.toContain('run_secretB');
    expect((await page('b')).body).not.toContain('run_secretA');
    // Another organisation's run, named as a topic, is an empty stream, and its transcript topic is not found.
    const named = await page('a', { topics: `run:${ids.B.run}` });
    expect(named.statusCode).toBe(200);
    expect(leaked({ status: 200, body: named.body, sent: '' }, ids.B)).toEqual([]);
    expect((await page('a', { topics: `run:${ids.B.run}:transcript` })).statusCode).toBe(404);
    // What the other organisation's operations said went to the other's log: not to this one, not to the built-in one.
    const ops = await page('a', { topics: 'operations' });
    // (Its own operations may name the other's ids: it asked to update them, and was told there is no such thing.)
    for (const m of [ids.B.operation, ids.B.abOperation, 'mark-B'])
      expect(ops.body).not.toContain(m);
    const local = await krama.ports.events.read({ topics: ['operations'], limit: 1000 });
    expect(JSON.stringify(local)).not.toContain(ids.A.operation);
    expect(JSON.stringify(local)).not.toContain(ids.B.operation);
    expect(
      JSON.stringify(
        await krama.forOrg(ORG_B).ports.events.read({ topics: ['operations'], limit: 1000 }),
      ),
    ).toContain(ids.B.operation);

    // A ticket acts in the organisation it was asked for in, and cannot be turned to another.
    const crossed = await page('ab', { ticket: await ticket('ab', ORG_A), org: ORG_B });
    expect(crossed.statusCode).toBe(403);
    expect(crossed.body).not.toContain('run_secret');
    const asked = await page('ab', { ticket: await ticket('ab', ORG_A) });
    expect(asked.statusCode).toBe(200);
    expect(asked.body).toContain('run_secretA');
    expect(asked.body).not.toContain('run_secretB');
    const other = await page('ab', { ticket: await ticket('ab', ORG_B), org: ORG_B });
    expect(other.body).toContain('run_secretB');
    expect(other.body).not.toContain('run_secretA');
    // A ticket is for one use.
    const once = await ticket('ab', ORG_A);
    expect((await page('ab', { ticket: once })).statusCode).toBe(200);
    expect((await page('ab', { ticket: once })).statusCode).toBe(401);
  });

  it('streams only the organisation a ticket was made for, live', async () => {
    const server = apps['ab']!;
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}${V1}`;
    const t = (
      (await (
        await fetch(`${base}/events/tickets`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-krama-org': ORG_A },
        })
      ).json()) as { ticket: string }
    ).ticket;
    const abort = new AbortController();
    const res = await fetch(`${base}/events?ticket=${t}`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    let text = '';
    const reading = (async () => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          text += dec.decode(value);
        }
      } catch {
        /* aborted */
      }
    })();
    // The other organisation's event first, then this one's: when this one's has arrived, the other's would have.
    for (const [org, id] of [
      [ORG_B, 'run_liveB'],
      [ORG_A, 'run_liveA'],
    ] as const)
      await krama.forOrg(org).ports.events.append({
        type: 'run.created',
        subject: { type: 'run', id },
        runId: id as never,
        data: {},
      });
    for (let n = 0; n < 200 && !text.includes('run_liveA'); n++)
      await new Promise((r) => setTimeout(r, 10));
    abort.abort();
    await reading;
    expect(text).toContain('run_liveA');
    expect(text).not.toContain('run_liveB');
    expect(text).not.toContain('run_secretB');
  });

  it('puts an upload in the uploader`s organisation only', async () => {
    const up = await apps['a']!.inject({
      method: 'POST',
      url: `${V1}/artifacts?type=input`,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'text/plain',
        'x-krama-filename': 'uploaded-by-a.txt',
      },
      payload: Buffer.from('bytes of A, uploaded'),
    });
    expect(up.statusCode, up.body).toBe(201);
    const id = (up.json() as { id: string }).id;
    expect((await call('a', 'GET', `/artifacts/${id}`)).statusCode).toBe(200);
    expect((await call('b', 'GET', `/artifacts/${id}`)).statusCode).toBe(404);
    expect((await call('b', 'GET', `/artifacts/${id}/content`)).statusCode).toBe(404);
    expect((await call('ab', 'GET', `/artifacts/${id}`, { org: ORG_B })).statusCode).toBe(404);
    expect((await call('ab', 'GET', `/artifacts/${id}`, { org: ORG_A })).statusCode).toBe(200);
    // The file link handed to an agent is for one artifact of one organisation.
    const link = krama.downloads.tickets.issue(
      { ...principals['a']! },
      { scope: `artifact:${ids.B.artifact}` },
    );
    const via = await apps['a']!.inject({
      method: 'GET',
      url: `${V1}/artifacts/${ids.B.artifact}/content?ticket=${link.ticket}`,
    });
    expect(via.statusCode).toBe(404);
  });

  it('audit bundles: a bundle is matched only against the acting organisation`s own runs and chain', async () => {
    const exported = await call('b', 'GET', `/runs/${ids.B.run}/transcript/export`);
    expect(exported.statusCode).toBe(200);
    expect((await call('a', 'GET', `/runs/${ids.B.run}/transcript/export`)).statusCode).toBe(404);
    const verify = (who: string, bundle: Buffer) =>
      apps[who]!.inject({
        method: 'POST',
        url: `${V1}/audit/verify`,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/gzip' },
        payload: bundle,
      });
    const bundle = exported.rawPayload;
    expect((await verify('b', bundle)).json()).toMatchObject({ ok: true, anchored: true });
    // A holds no such run: the bundle is checked against itself only, and nothing of B is read.
    expect((await verify('a', bundle)).json()).toMatchObject({ ok: true, anchored: false });
    // A's control export holds none of B's records.
    const control = await call('a', 'GET', '/audit/export');
    expect(control.statusCode).toBe(200);
    const text = gunzipSync(control.rawPayload).toString('utf8');
    expect(text).not.toContain(ids.B.run);
  });

  it('answers a webhook the same for a schedule of any organisation as for none', async () => {
    const answer = async (token: string) => {
      const res = await apps['a']!.inject({
        method: 'POST',
        url: `${V1}/triggers/webhooks/${token}`,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      return { status: res.statusCode, code: (res.json() as { code?: string }).code };
    };
    const none = await answer('sch_doesNotExist');
    expect(none.status).toBe(401);
    expect(await answer(ids.A.schedule)).toEqual(none);
    expect(await answer(ids.B.schedule)).toEqual(none);

    // A webhook schedule of an organisation, signed with its secret, fires in that organisation: the run is its own, and
    // nothing starts anywhere else.
    process.env['KRAMA_SECRET_ISO_HOOK'] = 'whsec-iso-0123456789abcdef';
    try {
      const made = await call('b', 'POST', '/schedules', {
        body: {
          ...scheduleDraft('B'),
          name: 'fresh-B hook',
          trigger: { type: 'webhook', url: 'x', secretRef: 'iso-hook' },
        },
        headers: { 'idempotency-key': 'k-hook' },
      });
      expect(made.statusCode, made.body).toBe(201);
      const sch = made.json() as { id: string };
      const body = '{}';
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', 'whsec-iso-0123456789abcdef')
        .update(`${ts}.${body}`)
        .digest('hex');
      const before = (await call('b', 'GET', `/schedules/${sch.id}/runs`)).json() as {
        items: unknown[];
      };
      const res = await apps['a']!.inject({
        method: 'POST',
        url: `${V1}/triggers/webhooks/${sch.id}`,
        headers: {
          'content-type': 'application/json',
          'x-krama-timestamp': ts,
          'x-krama-signature': `sha256=${sig}`,
        },
        payload: body,
      });
      const after = (await call('b', 'GET', `/schedules/${sch.id}/runs`)).json() as {
        items: unknown[];
      };
      expect(res.statusCode).toBe(202);
      expect(after.items).toHaveLength(before.items.length + 1);
      expect((await call('a', 'GET', `/schedules/${sch.id}/runs`)).statusCode).toBe(404);
    } finally {
      delete process.env['KRAMA_SECRET_ISO_HOOK'];
    }
  });

  it('gives a preview of another organisation the answer of no preview, and fails an update of another`s thing', async () => {
    const detail = (res: { json(): unknown }) => {
      const j = res.json() as { status: number; code: string; detail: string };
      return { status: j.status, code: j.code, detail: j.detail };
    };
    const install = (who: string, previewId: string, digest: string, consent: object) =>
      call(who, 'POST', '/packs', {
        body: { previewId, manifestDigest: digest, consent },
        headers: { 'idempotency-key': `k-${Math.random()}` },
      });
    const unknown = await install('a', 'pv_doesNotExist', ids.B.manifestDigest, ids.B.consent);
    const crossed = await install('a', ids.B.previewId, ids.B.manifestDigest, ids.B.consent);
    expect(detail(crossed)).toEqual(detail(unknown));
    expect((await call('a', 'GET', `/packs/${ids.B.previewId}`)).statusCode).toBe(404);
    expect(
      ((await call('a', 'GET', '/packs')).json() as { items: { id: string }[] }).items.map(
        (p) => p.id,
      ),
    ).not.toContain(ids.B.pack);

    // An update preview of another organisation's pack is accepted as work and fails as not found.
    for (const [path, id] of [
      [`/packs/${ids.B.pack}/update/preview`, ids.B.pack],
      [`/agent-definitions/${enc(ids.B.agentDef)}/update/preview`, ids.B.agentDef],
    ] as const) {
      const res = await call('a', 'POST', path, { body: {} });
      expect(res.statusCode).toBe(202);
      const op = await finished('a', ORG_A, (res.json() as { id: string }).id);
      expect(op.status).toBe('failed');
      expect(op.error).toMatchObject({ status: 404 });
      expect(JSON.stringify(op)).not.toContain(ids.B.org);
      expect(id).toBeTruthy();
    }
  });

  it('shows a caller of no organisation nothing, and the open routes carry nothing of any', async () => {
    const wrong: string[] = [];
    for (const r of ROUTES) {
      const e = CLASSIFIED[r.operationId];
      if (e?.kind !== 'public') continue;
      const res = await apps['a']!.inject({
        method: r.method as 'GET',
        url: `${V1}${fill(r, ids.B)}`,
      });
      const body = res.body;
      if (res.statusCode === 401 || res.statusCode === 403)
        wrong.push(`${r.operationId} wants a credential: ${res.statusCode}`);
      if ([...ids.A.marks, ...ids.B.marks].some((m) => body.includes(m)))
        wrong.push(`${r.operationId} carries organisation data`);
    }
    expect(wrong).toEqual([]);
  });
});
