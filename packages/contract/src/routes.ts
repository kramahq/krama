import { z } from 'zod';
import { API_BASE_PATH, jsonSchema, page } from './schemas/common.js';
import { auditBundleVerifyResult, auditRecord, auditVerifyResult } from './schemas/audit.js';
import { runChangeSet } from './schemas/changes.js';
import {
  backendModels,
  checkMachine,
  machineHealth,
  systemHealth,
} from './schemas/system-health.js';
import { backendCheckResult, backendDescriptor } from './schemas/backends.js';
import {
  activityItem,
  artifact,
  createRun,
  decision,
  deferDecision,
  finding,
  gitStatus,
  phase,
  reassignDecision,
  resolveDecision,
  run,
  runCost,
  step,
  treeEntry,
  workspace,
  workspaceDiff,
} from './schemas/work.js';
import {
  agent,
  agentDefinition,
  agentPreviewRequest,
  agentVersion,
  agentUpdatePreviewRequest,
  agentMatchRequest,
  agentMatchResult,
  installPack,
  pack,
  permissionRequest,
  packPreviewRequest,
  packSandbox,
  setPackSandbox,
  skill,
} from './schemas/catalog.js';
import { orgSandboxes, orgUsage, setOrgSandboxes, setQuotas } from './schemas/quotas.js';
import {
  editGitHomeAgent,
  gitHome,
  gitHomeAgent,
  gitHomeAgentChangeResult,
  gitHomeAgentUpdateResult,
  gitHomeContents,
  gitHomeRepository,
  gitHomeWrite,
  setGitHomeRepository,
  updateGitHomeAgentUses,
} from './schemas/git-home.js';
import {
  createStudioPack,
  publishStudioPack,
  rollbackStudioPack,
  studioChangeRequest,
  studioChangeResult,
  studioCheckRequest,
  studioDiff,
  studioDocument,
  studioHistory,
  findStudioSkills,
  foundStudioSkills,
  studioOptions,
  studioPack,
  studioPublishPreview,
  studioPublishResult,
  studioPushResult,
  studioTrial,
  tryStudioPack,
  useStudioVersion,
} from './schemas/studio.js';
import {
  createEnrolmentToken,
  enrolmentTokenCreated,
  enrolmentTokenSummary,
  listRunnersQuery,
  runnerRollout,
  runnerSettings,
  runnerSummary,
  updateRunner,
  updateRunnerRollout,
  updateRunnerSettings,
} from './schemas/runners.js';
import {
  createOrgSecret,
  orgSecret,
  orgSecretSettings,
  orgSecretTestResult,
  updateOrgSecret,
  updateOrgSecretSettings,
} from './schemas/secrets.js';
import {
  addTool,
  renderTool,
  renderedTool,
  tool,
  toolDetail,
  toolOrigin,
  toolStatus,
  updateTool,
} from './schemas/tools.js';
import {
  catalogueAgent,
  catalogueAgentDetail,
  catalogueAgentKind,
  catalogueAgentOrigin,
  catalogueAgentPage,
  updateCatalogueAgent,
} from './schemas/agent-catalogue.js';
import {
  authSession,
  createIdentityConnection,
  identityConnection,
  orgMember,
  updateMember,
  signInCallbackQuery,
  signInQuery,
  signOutResult,
  updateIdentityConnection,
} from './schemas/identity.js';
import {
  auditEntry,
  budget,
  capabilities,
  createProject,
  eventEnvelope,
  eventTicket,
  grantedPermission,
  health,
  me,
  memoryRecord,
  memoryScope,
  operation,
  project,
  schedule,
  source,
  usageReport,
  webhookReceipt,
} from './schemas/platform.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteDef {
  operationId: string;
  method: HttpMethod;
  /** Path relative to `/api/v1`, with `{param}` placeholders. */
  path: string;
  tag: string;
  summary: string;
  /** Permission required (contract section 6.8). `public` means no auth. */
  perm: string;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Success body; omit for 204. */
  response?: z.ZodType;
  /** Success status (default 200). */
  status?: 200 | 201 | 202 | 204 | 303;
  /** Needs the `Idempotency-Key` header. */
  idempotent?: boolean;
  /** Needs `If-Match`. */
  ifMatch?: boolean;
  /** Streams `text/event-stream` instead of JSON. */
  stream?: boolean;
  /** Longer text for the operation, beyond the summary. */
  description?: string;
  /** Request headers the operation reads, besides `Idempotency-Key` and `If-Match`. */
  headers?: { name: string; description: string; required?: boolean }[];
  /**
   * Other answers the operation gives, besides the success status and the default problem. `schema` is the body (JSON);
   * without one a problem is documented (`application/problem+json`).
   */
  alsoResponds?: { status: number; description: string; schema?: z.ZodType }[];
  /**
   * The request body is raw bytes, not JSON: documented as a binary body. The route is registered by hand, with its
   * own body handling, instead of through the generic JSON path.
   */
  rawBody?: { description: string };
  /**
   * The answer is a redirect (`303 See Other` with a `Location`), for a browser to follow: the steps of signing in with an
   * identity provider. There is no body.
   */
  redirect?: { description: string };
  /** Present in Cut 1 (UI-CUT-1). */
  cut1: boolean;
}

const list = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
  sort: z.string().optional(),
  q: z.string().optional(),
  fields: z.string().optional(),
});
const q = (shape: z.ZodRawShape = {}) => list.extend(shape);
const str = z.string().optional();
const generic = jsonSchema;
const genericPage = page(generic);

type Opts = Partial<Omit<RouteDef, 'operationId' | 'method' | 'path' | 'tag' | 'summary' | 'perm'>>;
const routes: RouteDef[] = [];
const def =
  (tag: string) =>
  (
    method: HttpMethod,
    path: string,
    operationId: string,
    summary: string,
    perm: string,
    o: Opts = {},
  ) => {
    routes.push({ operationId, method, path, tag, summary, perm, cut1: true, ...o });
  };
const later = (o: Opts = {}): Opts => ({ cut1: false, ...o });
const asyncOp: Opts = { status: 202, response: operation };

// ---- A. Platform -----------------------------------------------------------
{
  const d = def('Platform');
  d(
    'GET',
    '/capabilities',
    'getCapabilities',
    'Feature flags, versions, limits, viewers',
    'public',
    { response: capabilities },
  );
  d('GET', '/health', 'getHealth', 'Liveness and component status', 'public', { response: health });
  d('GET', '/system-health', 'getSystemHealth', 'Which agents each machine can run', 'operator', {
    response: systemHealth,
    description:
      'The machine the server runs on and the machines connected to it, with each agent backend: whether it is ready, installs itself at first use, needs a sign-in or has a problem, and what to do about it. An administrator sees every machine and every detail; anyone else the machines they connected, and of the server only whether each agent is ready.',
  });
  d('POST', '/system-health/check', 'checkSystemHealth', 'Look at a machine again', 'operator', {
    body: checkMachine,
    response: machineHealth,
    description:
      "Looks again at one machine's agents (or at one agent) and answers with what was found. With `install` the agent's wrapper is installed now and not at first use: an administrator only, and only on the server's own machine.",
  });
  d('GET', '/me', 'getMe', 'Identity, roles, permissions, preferences', 'any', {
    response: me,
    headers: [
      {
        name: 'X-Krama-Org',
        description:
          'The organisation to act in, for a caller that belongs to several; every route takes it. Absent: the first in `organizations`.',
      },
    ],
  });
  d('PATCH', '/me/preferences', 'patchPreferences', 'Update UI preferences', 'any', {
    body: generic,
    response: me,
  });
  d('GET', '/search', 'search', 'Global search', 'viewer', {
    query: z.object({ q: z.string(), types: str }),
    response: genericPage,
    ...later(),
  });
  d('GET', '/operations/{id}', 'getOperation', 'Long-running operation status', 'owner/admin', {
    response: operation,
  });
  d('POST', '/operations/{id}/cancel', 'cancelOperation', 'Cancel an operation', 'owner/admin', {
    response: operation,
  });
  d('GET', '/settings', 'getSettings', 'Engine settings', 'admin', {
    response: generic,
    ...later(),
  });
  d('PATCH', '/settings', 'patchSettings', 'Update engine settings', 'admin', {
    body: generic,
    response: generic,
    ...later(),
  });
}

// ---- Identity (ADR-0038) ---------------------------------------------------
{
  // Sign-in arrives with the hosted service (M13), after the first UI cut: the mock does not serve these routes.
  const d0 = def('Identity');
  const d: typeof d0 = (method, path, operationId, summary, perm, o = {}) =>
    d0(method, path, operationId, summary, perm, later(o));
  d('GET', '/auth/sign-in', 'signIn', 'Start signing in with an identity provider', 'public', {
    query: signInQuery,
    status: 303,
    redirect: {
      description:
        "To the provider's authorization endpoint (authorization code flow with PKCE, `state` and `nonce`), or back to the app with `?signInError=` when no provider takes this address.",
    },
    description:
      'For a browser. The organisation is found from the domain of `email`, or named with `org`. Sets a short-lived, HttpOnly cookie that ties the answer to this browser.',
  });
  d(
    'GET',
    '/orgs/{orgId}/sign-in',
    'signInToOrganization',
    "Start signing in at an organisation's own address",
    'public',
    {
      query: signInQuery.pick({ connection: true, email: true, returnTo: true }),
      status: 303,
      redirect: { description: "To the provider's authorization endpoint" },
    },
  );
  d('GET', '/auth/callback', 'completeSignIn', "The provider's answer (redirect URI)", 'public', {
    query: signInCallbackQuery,
    status: 303,
    redirect: {
      description:
        'Back to the app with a session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`), or with `?signInError=` when the answer is refused.',
    },
    description:
      'The exact redirect URI to register with the provider is `<public URL>/api/v1/auth/callback`. The answer is checked for `state`, `iss` (RFC 9207), PKCE and the ID token (signature from the provider JWKS, issuer, audience, expiry, `nonce`).',
  });
  d(
    'GET',
    '/auth/session',
    'getSession',
    'Whether the caller is signed in, and the CSRF token',
    'public',
    {
      response: authSession,
    },
  );
  d('POST', '/auth/sign-out', 'signOut', 'End the session', 'public', {
    response: signOutResult,
    description:
      "Ends the session on this server and clears its cookie. With a session it needs the `X-Krama-CSRF` header. `redirectTo` is the provider's end-session address (OpenID Connect RP-initiated logout), when it has one.",
  });
  d(
    'GET',
    '/identity/connections',
    'listIdentityConnections',
    "The organisation's identity providers",
    'admin',
    {
      response: page(identityConnection),
    },
  );
  d(
    'POST',
    '/identity/connections',
    'createIdentityConnection',
    'Connect an identity provider',
    'admin',
    {
      body: createIdentityConnection,
      response: identityConnection,
      status: 201,
    },
  );
  d(
    'GET',
    '/identity/connections/{id}',
    'getIdentityConnection',
    'One identity provider connection',
    'admin',
    {
      response: identityConnection,
    },
  );
  d(
    'PATCH',
    '/identity/connections/{id}',
    'updateIdentityConnection',
    'Change an identity provider connection',
    'admin',
    {
      body: updateIdentityConnection,
      response: identityConnection,
    },
  );
  d(
    'DELETE',
    '/identity/connections/{id}',
    'deleteIdentityConnection',
    'Remove an identity provider connection',
    'admin',
    {
      status: 204,
    },
  );
  d('GET', '/members', 'listMembers', 'The people of the organisation and their roles', 'admin', {
    response: page(orgMember),
    cut1: true,
    description:
      'Everyone who has signed in to the organisation, with the highest role each holds. A caller on the static token is not a person and is not listed.',
  });
  d('PATCH', '/members/{userId}', 'updateMember', "Change a person's role", 'admin', {
    body: updateMember,
    response: orgMember,
    cut1: true,
    description:
      "Sets the person's role in the organisation (the roles below it come with it). Takes effect on their next request. The last administrator cannot be changed to a lower role: 409.",
  });
}

// ---- Runners (ADR-0038, ADR-0035) -------------------------------------------
{
  // A runner attaches through the authorization server's own endpoints (`/oauth/...`, RFC 8252 and RFC 8628) and the
  // approval page, not through this API; this is how it is listed, revoked and governed afterwards.
  const d0 = def('Runners');
  const d: typeof d0 = (method, path, operationId, summary, perm, o = {}) =>
    d0(method, path, operationId, summary, perm, later(o));
  d('GET', '/runners', 'listRunners', 'The runners of the organisation', 'operator', {
    query: listRunnersQuery,
    response: page(runnerSummary),
    description:
      'An administrator sees every runner of the organisation; anyone else sees the runners they attached.',
  });
  d('GET', '/runners/{id}', 'getRunner', 'One runner', 'operator', {
    response: runnerSummary,
    description: 'Administrators, and the person who attached it.',
  });
  d('PATCH', '/runners/{id}', 'updateRunner', 'Rename a runner', 'operator', {
    body: updateRunner,
    response: runnerSummary,
    description:
      'Changes what the machine is called in lists. Administrators, and the person who attached it. A revoked runner keeps its name (`409`). The name the runner gives itself when it connects never replaces it.',
  });
  d('POST', '/runners/{id}/revoke', 'revokeRunner', 'Revoke a runner', 'operator', {
    response: runnerSummary,
    description:
      'Ends the runner for good: its key stops authenticating, its tokens stop being accepted and its connection is closed. Administrators, and the person who attached it. Revoking twice is not an error.',
  });
  d('GET', '/runner-settings', 'getRunnerSettings', "The organisation's runner settings", 'admin', {
    response: runnerSettings,
  });
  d('PUT', '/runner-settings', 'updateRunnerSettings', 'Change the runner settings', 'admin', {
    body: updateRunnerSettings,
    response: runnerSettings,
  });
  d('GET', '/runner-rollout', 'getRunnerRollout', 'The rollout of runner versions', 'admin', {
    response: runnerRollout,
    description:
      "The minimum and recommended runner versions, the staged-rollout percentage and whether it is stopped, with how many of the organisation's runners are on each version. Read-only for an organisation administrator; `canEdit` says whether the caller may change it.",
  });
  d(
    'PUT',
    '/runner-rollout',
    'updateRunnerRollout',
    'Change the rollout of runner versions',
    'any',
    {
      body: updateRunnerRollout,
      response: runnerRollout,
      description:
        'Platform administrators only. Moves runners on the next connection or at once when they are connected: raising the percentage adds runners, never takes any away; `stopped` holds everybody where they are (the minimum still applies). A version is announced only; each runner downloads it from the fixed release address and checks its signature.',
    },
  );
  d(
    'GET',
    '/runner-enrolments',
    'listEnrolmentTokens',
    'Enrolment tokens made for the organisation',
    'admin',
    {
      response: page(enrolmentTokenSummary),
      description: 'Never includes a token value.',
    },
  );
  d(
    'POST',
    '/runner-enrolments',
    'createEnrolmentToken',
    'Make a one-time enrolment token',
    'admin',
    {
      body: createEnrolmentToken,
      response: enrolmentTokenCreated,
      status: 201,
      description:
        "For unattended machines and fleets. Single use, valid for about an hour, and usable only together with the registering runner's new public key. Refused (`409`) until enrolment is turned on in the runner settings. The value is shown once.",
    },
  );
  d(
    'POST',
    '/runner-enrolments/{id}/revoke',
    'revokeEnrolmentToken',
    'Revoke an enrolment token before it is used',
    'admin',
    {
      response: enrolmentTokenSummary,
      description:
        'The token can no longer attach a machine. A token that was already used is refused (`409`): revoke the runner it attached instead. Revoking twice, or a token that has expired, is not an error.',
    },
  );
}

// ---- Secrets (ADR-0036, ADR-0035) ---------------------------------------------
{
  // The organisation's own credentials for hosted agents. Operators may see names and whether they are set; only
  // administrators write. No operation returns a value.
  const d0 = def('Secrets');
  const d: typeof d0 = (method, path, operationId, summary, perm, o = {}) =>
    d0(method, path, operationId, summary, perm, later(o));
  d(
    'GET',
    '/secrets',
    'listOrgSecrets',
    "The organisation's secrets (names, never values)",
    'operator',
    {
      response: page(orgSecret),
      description:
        'Who set each, when, and when a hosted agent last used it. A value is write-only: it is never returned.',
    },
  );
  d('POST', '/secrets', 'createOrgSecret', 'Add a secret', 'admin', {
    body: createOrgSecret,
    response: orgSecret,
    status: 201,
    description:
      'The value is stored sealed (or in the external manager the organisation chose) and is shown to no one afterwards. A name that exists is `409`.',
  });
  d('GET', '/secrets/{name}', 'getOrgSecret', 'One secret (never its value)', 'operator', {
    response: orgSecret,
  });
  d(
    'PUT',
    '/secrets/{name}',
    'updateOrgSecret',
    "Replace a secret's value or change its notes",
    'admin',
    {
      body: updateOrgSecret,
      response: orgSecret,
    },
  );
  d('DELETE', '/secrets/{name}', 'deleteOrgSecret', 'Delete a secret', 'admin', { status: 204 });
  d('POST', '/secrets/{name}/test', 'testOrgSecret', 'Check that a secret has a value', 'admin', {
    response: orgSecretTestResult,
    description:
      'Says whether a value is stored where the secret is kept (inside Krama, or in the external manager). It does not say whether the provider accepts it, and it shows nothing of it.',
  });
  d(
    'GET',
    '/secret-settings',
    'getOrgSecretSettings',
    'Where the organisation keeps its secrets',
    'admin',
    {
      response: orgSecretSettings,
    },
  );
  d(
    'PUT',
    '/secret-settings',
    'updateOrgSecretSettings',
    'Choose where secrets are kept',
    'admin',
    {
      body: updateOrgSecretSettings,
      response: orgSecretSettings,
      description:
        "Inside Krama (sealed in its database) or an external manager (HashiCorp Vault KV v2). The manager's token is write-only.",
    },
  );
}

// ---- Events ----------------------------------------------------------------
{
  const d = def('Events');
  d(
    'GET',
    '/events',
    'streamEvents',
    'SSE stream; `?after=` with `Accept: application/json` replays a page',
    'viewer',
    {
      query: z.object({
        topics: str,
        cursor: str,
        after: str,
        limit: z.coerce.number().optional(),
        ticket: str,
      }),
      response: page(eventEnvelope),
      stream: true,
    },
  );
  d('POST', '/events/tickets', 'createEventTicket', 'Single-use SSE ticket (60 s)', 'viewer', {
    response: eventTicket,
    status: 201,
  });
}

// ---- B. Work ---------------------------------------------------------------
{
  const d = def('Runs');
  d('POST', '/runs', 'createRun', 'Create and plan a run', 'requester', {
    body: createRun,
    response: run,
    status: 201,
    idempotent: true,
  });
  d('GET', '/runs', 'listRuns', 'List runs', 'viewer', {
    query: q({
      status: str,
      pack: str,
      project: str,
      trigger: str,
      labels: str,
      createdBy: str,
      expand: str,
    }),
    response: page(run),
  });
  d('GET', '/runs/{id}', 'getRun', 'Run detail', 'viewer', {
    query: z.object({ expand: str }),
    response: run,
  });
  d(
    'PATCH',
    '/runs/{id}',
    'patchRun',
    'Change mode, labels, budget.max, title',
    'requester(own)/operator',
    {
      body: z.object({
        mode: z.enum(['autopilot', 'review']).optional(),
        labels: z.array(z.string()).optional(),
        budget: z.object({ max: z.number() }).optional(),
        title: z.string().optional(),
      }),
      response: run,
      ifMatch: true,
    },
  );
  d('POST', '/runs/{id}/pause', 'pauseRun', 'Pause', 'requester(own)/operator', { response: run });
  d(
    'POST',
    '/runs/{id}/resume',
    'resumeRun',
    'Resume with optional context',
    'requester(own)/operator',
    {
      body: z.object({ context: z.string().trim().max(20_000).optional() }).optional(),
      response: run,
      description:
        'Continues a paused, interrupted, blocked or sleeping run. `context` is a note from the person to the orchestrator (what changed, what to do next); it is recorded in the run transcript and given to the orchestrator as it picks the run up.',
    },
  );
  d(
    'POST',
    '/runs/{id}/follow-ups',
    'followUpRun',
    'Ask for more on a completed run',
    'requester(own)/operator',
    {
      body: z.object({ text: z.string().trim().min(1).max(20_000) }),
      response: run,
    },
  );
  d('POST', '/runs/{id}/stop', 'stopRun', 'Stop', 'requester(own)/operator', {
    body: z.object({ reason: str }).optional(),
    response: run,
  });
  d('POST', '/runs/{id}/phases/{phaseId}/restart', 'restartPhase', 'Re-run a phase', 'operator', {
    body: z.object({ feedback: str }).optional(),
    response: run,
    ...later(),
  });
  d('POST', '/runs/{id}/fork', 'forkRun', 'Branch a run', 'requester', {
    body: z.object({ fromPhaseId: str, packRef: str }).optional(),
    response: run,
    status: 201,
    ...later(),
  });
  d(
    'POST',
    '/runs/estimate',
    'estimateRun',
    'Static phase preview and typical cost from history',
    'requester',
    {
      body: createRun,
      response: z.object({
        phases: z.array(phase.pick({ id: true, label: true, agentRoles: true, dependsOn: true })),
        typical: z.object({
          costUsd: z.number().nullable(),
          durationSeconds: z.number().nullable(),
          basedOnRuns: z.number(),
        }),
      }),
    },
  );
  d('GET', '/runs/{id}/phases', 'listPhases', 'Phases and outcomes', 'viewer', {
    response: z.object({ items: z.array(phase) }),
  });
  d('GET', '/runs/{id}/phases/{phaseId}', 'getPhase', 'One phase', 'viewer', { response: phase });
  d('GET', '/runs/{id}/steps', 'listSteps', 'Delegations (A2A tasks)', 'viewer', {
    query: q(),
    response: page(step),
  });
  d(
    'GET',
    '/runs/{id}/messages',
    'listRunMessages',
    'Orchestrator and agent conversation',
    'viewer',
    { query: q(), response: genericPage, ...later() },
  );
  d(
    'GET',
    '/runs/{id}/activity',
    'listActivity',
    'Tool calls, results, status; filter by agent, phase, type',
    'viewer',
    {
      query: q({ agent: str, phase: str, type: str }),
      response: page(activityItem),
    },
  );
  d('GET', '/runs/{id}/trace', 'getTrace', 'Span tree for the timeline view', 'viewer', {
    response: generic,
    ...later(),
  });
  d(
    'GET',
    '/runs/{id}/cost',
    'getRunCost',
    'Breakdown by phase, agent, backend, tool; unit-aware',
    'viewer',
    { response: runCost },
  );
  d('GET', '/runs/{id}/memory', 'getRunMemory', 'Records read or proposed by this run', 'viewer', {
    response: page(memoryRecord),
    ...later(),
  });
  d(
    'GET',
    '/runs/{id}/events',
    'streamRunEvents',
    'Run-scoped alias of /events?topics=run:{id}',
    'viewer',
    {
      query: z.object({ cursor: str, after: str, ticket: str }),
      response: page(eventEnvelope),
      stream: true,
    },
  );
  d('GET', '/runs/{id}/findings', 'listFindings', 'Findings across phases', 'viewer', {
    response: z.object({ items: z.array(finding) }),
    ...later(),
  });
}
{
  const d = def('Workspaces');
  d('GET', '/runs/{id}/workspaces', 'listWorkspaces', 'Workspaces and assigned agents', 'viewer', {
    response: z.object({ items: z.array(workspace) }),
  });
  d('GET', '/runs/{id}/workspaces/{wid}/tree', 'getWorkspaceTree', 'Directory tree', 'viewer', {
    query: z.object({ path: str }),
    response: z.object({ items: z.array(treeEntry) }),
  });
  d(
    'GET',
    '/runs/{id}/workspaces/{wid}/file',
    'getWorkspaceFile',
    'File content (binary-safe, Range)',
    'viewer',
    { query: z.object({ path: z.string() }) },
  );
  d(
    'GET',
    '/runs/{id}/workspaces/{wid}/git-status',
    'getWorkspaceGitStatus',
    'Git status',
    'viewer',
    { response: gitStatus },
  );
  d('GET', '/runs/{id}/workspaces/{wid}/diff', 'getWorkspaceDiff', 'Unified diff', 'viewer', {
    query: z.object({ base: str }),
    response: workspaceDiff,
  });
}
{
  const d = def('Artifacts');
  d('GET', '/runs/{id}/artifacts', 'listRunArtifacts', 'Artifacts of a run', 'viewer', {
    query: q({ phase: str, type: str, status: str }),
    response: page(artifact),
  });
  d('GET', '/artifacts', 'listArtifacts', 'Global list and search', 'viewer', {
    query: q({ type: str, status: str }),
    response: page(artifact),
    ...later(),
  });
  d('POST', '/artifacts', 'uploadArtifact', 'Upload a file', 'requester', {
    description:
      'The request body is the file itself (no multipart): it is streamed to the artifact store and never held whole in memory. Send the media type in `Content-Type` and the name in `X-Krama-Filename`. The media type is only a label: the bytes are never run or rendered by Krama. Uploading the same bytes twice stores them once and returns a new artifact record.',
    query: z.object({ type: z.string().optional() }),
    rawBody: { description: 'The file bytes.' },
    headers: [
      {
        name: 'X-Krama-Filename',
        description: 'The file name, UTF-8 and percent-encoded.',
        required: true,
      },
      {
        name: 'X-Krama-Sha256',
        description:
          'Hex SHA-256 of the bytes. When given, the upload is refused (422) if it differs.',
      },
    ],
    response: artifact,
    status: 201,
    alsoResponds: [
      { status: 413, description: 'The file is larger than the server accepts' },
      {
        status: 422,
        description: 'No file name, an empty body, or the SHA-256 does not match',
      },
    ],
  });
  d('GET', '/artifacts/{id}', 'getArtifact', 'Metadata and renditions', 'viewer', {
    response: artifact,
  });
  d(
    'GET',
    '/artifacts/{id}/content',
    'getArtifactContent',
    'Bytes (Range, ETag, Content-Type)',
    'viewer',
  );
  d(
    'GET',
    '/artifacts/{id}/renditions/{kind}',
    'getArtifactRendition',
    'Thumbnail, poster, waveform, slides',
    'viewer',
    later(),
  );
  d('GET', '/artifacts/{id}/versions', 'listArtifactVersions', 'Version chain', 'viewer', {
    response: page(artifact),
  });
  d('GET', '/artifacts/{id}/diff', 'getArtifactDiff', 'Text or structured diff', 'viewer', {
    query: z.object({ against: z.string() }),
    response: workspaceDiff,
    ...later(),
  });
  d('GET', '/artifacts/{id}/lineage', 'getArtifactLineage', 'Derived-from graph', 'viewer', {
    response: generic,
    ...later(),
  });
  d('POST', '/artifacts/{id}/status', 'setArtifactStatus', 'Mark final or rejected', 'approver', {
    body: z.object({ status: z.enum(['draft', 'in_review', 'final', 'rejected']) }),
    response: artifact,
    ...later(),
  });
}
{
  const d = def('Decisions');
  d('GET', '/decisions', 'listDecisions', 'The inbox', 'viewer', {
    query: q({
      status: str,
      kind: str,
      runId: str,
      assignee: str,
      overdue: z.coerce.boolean().optional(),
      /** `false`: leave out decisions snoozed until later (the inbox's default view); `true`: only those. */
      deferred: z.enum(['true', 'false']).optional(),
    }),
    response: page(decision),
  });
  d('GET', '/decisions/{id}', 'getDecision', 'Decision with context', 'viewer', {
    response: decision,
  });
  d(
    'POST',
    '/decisions/{id}/resolve',
    'resolveDecision',
    'Resolve (first resolve wins; engine is always notified)',
    'approver',
    {
      body: resolveDecision,
      response: decision,
    },
  );
  d('POST', '/decisions/{id}/defer', 'deferDecision', 'Snooze', 'approver', {
    body: deferDecision,
    response: decision,
    description:
      'Leaves a pending decision out of the default inbox view until `until`. It stays pending and can still be answered; a run waiting on it keeps waiting. `until` must be in the future, before the deadline, and at most 30 days ahead. Snoozing again replaces the time. Recorded in the audit log and in the run transcript.',
  });
  d('POST', '/decisions/{id}/reassign', 'reassignDecision', 'Reassign', 'approver/operator', {
    body: reassignDecision,
    response: decision,
    description:
      'Replaces who may answer a pending decision: the roles and people named. Publishes `decision.reassigned`, which notifies them. Recorded in the audit log and in the run transcript.',
  });
  d('GET', '/runs/{id}/decisions', 'listRunDecisions', 'Decisions of a run', 'viewer', {
    query: q({ status: str }),
    response: page(decision),
  });
}

// ---- C. Catalog ------------------------------------------------------------
{
  const d = def('Packs');
  d('GET', '/packs', 'listPacks', 'Installed and available packs', 'viewer', {
    query: q({ status: str, tag: str }),
    response: page(pack),
  });
  d('GET', '/packs/{id}', 'getPack', 'Pack detail', 'viewer', { response: pack });
  d('POST', '/packs/preview', 'previewPack', 'Resolve, validate, permission surface', 'author', {
    body: packPreviewRequest,
    ...asyncOp,
  });
  d('POST', '/packs', 'installPack', 'Install after consent', 'admin', {
    body: installPack,
    response: pack,
    status: 201,
    idempotent: true,
  });
  d(
    'POST',
    '/packs/{id}/update/preview',
    'previewPackUpdate',
    'Diff against a newer SHA',
    'admin',
    { body: z.object({ ref: z.string().optional() }).optional(), ...asyncOp, ...later() },
  );
  d('POST', '/packs/{id}/update', 'updatePack', 'Update after consent', 'admin', {
    body: installPack,
    response: pack,
    ...later(),
  });
  d('POST', '/packs/{id}/rollback', 'rollbackPack', 'Roll back to a SHA', 'admin', {
    body: z.object({ sha: z.string() }),
    response: pack,
    ...later(),
  });
  d('POST', '/packs/{id}/disable', 'disablePack', 'Disable', 'admin', {
    response: pack,
    ...later(),
  });
  d('POST', '/packs/{id}/enable', 'enablePack', 'Enable', 'admin', { response: pack, ...later() });
  d('DELETE', '/packs/{id}', 'uninstallPack', 'Uninstall', 'admin', { status: 204, ...later() });
  d(
    'GET',
    '/packs/{id}/sandbox',
    'getPackSandbox',
    'Whether the pack`s agents are sandboxed',
    'viewer',
    {
      response: packSandbox,
    },
  );
  d(
    'PUT',
    '/packs/{id}/sandbox',
    'setPackSandbox',
    'Choose whether the pack`s agents are sandboxed',
    'admin',
    {
      body: setPackSandbox,
      response: packSandbox,
    },
  );
  d('GET', '/packs/{id}/manifest', 'getPackManifest', 'Raw manifest', 'viewer', {
    response: generic,
  });
  d('GET', '/packs/{id}/files', 'getPackFiles', 'Read-only file browser', 'viewer', {
    query: z.object({ path: str }),
    response: generic,
    ...later(),
  });
  d('GET', '/packs/{id}/versions', 'listPackVersions', 'Installed history', 'viewer', {
    response: genericPage,
    ...later(),
  });
  d('GET', '/packs/{id}/runs', 'listPackRuns', 'Runs of this pack', 'viewer', {
    query: q(),
    response: page(run),
  });
  d(
    'GET',
    '/packs/{id}/inputs-schema',
    'getPackInputsSchema',
    'JSON Schema with ui hints',
    'viewer',
    { response: generic },
  );
}
{
  // The Studio (ADR-0022): where a pack is made, understood, changed, tried and put into use. The same routes serve a
  // person's screen and an agent that builds packs. `author` edits and tries; `operator` publishes, goes back and pushes;
  // allowing what a pack newly asks for stays with `admin`, checked when a version is put into use.
  // Not part of the first cut of the web app, so the mock server answers 501 for these until it has a Studio of its own.
  const studio = def('Studio');
  const d: typeof studio = (method, path, operationId, summary, perm, o = {}) =>
    studio(method, path, operationId, summary, perm, later(o));
  const name = 'A pack of the Studio is named by its own name, the `name:` of its pack file.';
  d('GET', '/studio/options', 'getStudioOptions', 'What there is to choose from', 'viewer', {
    response: studioOptions,
    description:
      'The backends and models an agent can run on, the agents in the pool, the names of the secrets, the packs that can be opened or copied, and what the caller may do.',
  });
  d('POST', '/studio/skills/find', 'findStudioSkills', 'The skills in a repository', 'author', {
    body: findStudioSkills,
    response: foundStudioSkills,
    description:
      'Reads a repository at one commit and lists the skill folders in it, to copy one into a pack with `copySkill`. Nothing is kept and nothing of the repository is run. The same rules hold as for an agent taken from a repository: which hosts may be reached, and signed sources where they are required.',
  });
  d('GET', '/studio/packs', 'listStudioPacks', 'Packs made here', 'viewer', {
    response: page(studioPack),
  });
  d('POST', '/studio/packs', 'createStudioPack', 'Start a pack', 'author', {
    body: createStudioPack,
    response: studioPack,
    status: 201,
    description:
      'From nothing (a lead), or as a copy of a pack in the catalogue or of another pack of the Studio. The original is never changed.',
  });
  d('GET', '/studio/packs/{name}', 'getStudioPack', 'One pack and where it stands', 'viewer', {
    response: studioPack,
    description: name,
  });
  d(
    'DELETE',
    '/studio/packs/{name}',
    'deleteStudioPack',
    'Delete a pack that is not in use',
    'author',
    {
      status: 204,
    },
  );
  d(
    'GET',
    '/studio/packs/{name}/document',
    'getStudioDocument',
    'One state of a pack, whole',
    'viewer',
    {
      query: z.object({ at: str }),
      response: studioDocument,
      description:
        'The exact pack file, the same as data, the team and how it works as a person reads it, and what is wrong. `at` is `draft` (the default), `published`, a version number or a save id.',
    },
  );
  d('GET', '/studio/packs/{name}/file', 'getStudioFile', 'A file beside the pack file', 'viewer', {
    query: z.object({ path: z.string(), at: str }),
    response: generic,
  });
  d('POST', '/studio/packs/{name}/changes', 'changeStudioPack', 'Change the draft', 'author', {
    body: studioChangeRequest,
    response: studioChangeResult,
    description:
      'Applies the changes and saves them as one step, by the caller. With `preview` nothing is saved: the answer is what the draft would be and what would change, to be shown and accepted or not. A change that holds a credential is refused, with where it was found.',
  });
  d(
    'POST',
    '/studio/packs/{name}/undo',
    'undoStudioChanges',
    'Go back to an earlier save',
    'author',
    {
      body: z.object({ to: z.string().min(7) }),
      response: studioChangeResult,
      description:
        'Makes the draft what it was at that save, as a new save. What came after is undone and stays in the history.',
    },
  );
  d(
    'DELETE',
    '/studio/packs/{name}/draft',
    'discardStudioDraft',
    'Discard work in progress',
    'author',
    {
      response: studioPack,
    },
  );
  d(
    'GET',
    '/studio/packs/{name}/diff',
    'getStudioDiff',
    'What differs between two states',
    'viewer',
    {
      query: z.object({ from: str, to: str }),
      response: studioDiff,
      description:
        'By default what is published against the draft. Each of `from` and `to` is `draft`, `published`, a version number or a save id.',
    },
  );
  d('GET', '/studio/packs/{name}/history', 'getStudioHistory', 'Versions and saves', 'viewer', {
    response: studioHistory,
  });
  d(
    'GET',
    '/studio/packs/{name}/publish',
    'previewStudioPublish',
    'What publishing would do',
    'viewer',
    { response: studioPublishPreview },
  );
  d(
    'POST',
    '/studio/packs/{name}/publish',
    'publishStudioPack',
    'Publish a new version',
    'operator',
    {
      body: publishStudioPack,
      response: studioPublishResult,
      description:
        'Makes the draft a version that never changes, and puts it into use unless `use` is false. When it asks for something no version of the pack was allowed, it is published but not in use until a person who may allow that sends the permissions in `consent`.',
    },
  );
  d('POST', '/studio/packs/{name}/use', 'useStudioVersion', 'Put a version into use', 'operator', {
    body: useStudioVersion,
    response: studioPublishResult,
  });
  d(
    'POST',
    '/studio/packs/{name}/rollback',
    'rollbackStudioPack',
    'Go back to a version',
    'operator',
    {
      body: rollbackStudioPack,
      response: studioPublishResult,
      description:
        'Publishes the content of an earlier version again as a new version and puts it into use. No version is changed or removed.',
    },
  );
  d('POST', '/studio/packs/{name}/check', 'checkStudioPack', 'Check it will work here', 'author', {
    body: studioCheckRequest.optional(),
    ...asyncOp,
    description:
      "What is missing to run the pack on this instance (a backend, a credential, a secret). With `start`, every agent the lead can reach is also started once. The operation's result is a `studioCheckResult`.",
  });
  d('POST', '/studio/packs/{name}/try', 'tryStudioPack', 'Try it on a task', 'author', {
    body: tryStudioPack,
    response: z.object({
      /** Absent when something has to be allowed first. */
      run: run.optional(),
      needs: z
        .object({ permissions: z.array(permissionRequest), mayAllow: z.boolean() })
        .optional(),
    }),
    description:
      'Starts a run of the draft (or of a version) without putting it into use: only this run reads it, and every other run keeps getting what is in use.',
  });
  d('GET', '/studio/packs/{name}/trials', 'listStudioTrials', 'Runs that tried it', 'viewer', {
    response: page(studioTrial),
  });
  d('PUT', '/studio/packs/{name}/remote', 'setStudioRemote', 'Say where to push it', 'operator', {
    body: z.object({ url: z.string().min(1) }),
    response: studioPack,
  });
  d('POST', '/studio/packs/{name}/push', 'pushStudioPack', 'Push it to its remote', 'operator', {
    response: studioPushResult,
    description:
      'Sends what is published and its versions to the remote, with the git credentials of the machine Krama runs on. Nothing is forced; what the remote refuses is reported.',
  });
  d('GET', '/studio/packs/{name}/export', 'exportStudioPack', 'The pack as files', 'viewer', {
    query: z.object({ at: str }),
    description: 'A zip archive of the pack directory at the draft, or at `at`.',
  });
  d(
    'GET',
    '/studio/catalog/{id}/document',
    'getCatalogPackDocument',
    'Read any pack in the catalogue',
    'viewer',
    {
      response: studioDocument,
      description:
        'The same reading as a pack of the Studio gets, for a pack that was installed or ships with Krama: to understand it before using or copying it.',
    },
  );
}
{
  const d = def('Agent definitions');
  d('GET', '/agent-definitions', 'listAgentDefinitions', 'List definitions', 'viewer', {
    query: q({ role: str, capability: str, pack: str, backend: str }),
    response: page(agentDefinition),
  });
  d(
    'GET',
    '/agent-definitions/{id}',
    'getAgentDefinition',
    'Definition (id = role/variant)',
    'viewer',
    { response: agentDefinition },
  );
  d(
    'POST',
    '/agent-definitions/preview',
    'previewAgentDefinition',
    'Preview a git-sourced agent',
    'author',
    {
      body: agentPreviewRequest,
      ...asyncOp,
      ...later(),
    },
  );
  d(
    'POST',
    '/agent-definitions',
    'installAgentDefinition',
    'Install an agent after consent',
    'admin',
    {
      body: installPack,
      response: agentDefinition,
      status: 201,
      idempotent: true,
      ...later(),
    },
  );
  d(
    'POST',
    '/agent-definitions/{id}/update/preview',
    'previewAgentDefinitionUpdate',
    'Preview an agent update',
    'admin',
    {
      body: agentUpdatePreviewRequest.optional(),
      ...asyncOp,
      ...later(),
    },
  );
  d(
    'POST',
    '/agent-definitions/{id}/update',
    'updateAgentDefinition',
    'Update an agent after consent',
    'admin',
    {
      body: installPack,
      response: agentDefinition,
      ...later(),
    },
  );
  d(
    'POST',
    '/agent-definitions/{id}/rollback',
    'rollbackAgentDefinition',
    'Restore an installed agent version',
    'admin',
    {
      body: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), digest: z.string().optional() }),
      response: agentDefinition,
      ...later(),
    },
  );
  d(
    'GET',
    '/agent-definitions/{id}/versions',
    'listAgentDefinitionVersions',
    'Installed agent history',
    'viewer',
    {
      response: page(agentVersion),
      ...later(),
    },
  );
  d(
    'DELETE',
    '/agent-definitions/{id}',
    'uninstallAgentDefinition',
    'Uninstall an agent',
    'admin',
    { status: 204, ...later() },
  );
  d('GET', '/mcp-servers', 'listMcpServers', 'MCP catalog and connectivity', 'viewer', {
    response: genericPage,
    ...later(),
  });
}
{
  const d = def('Projects');
  d('GET', '/projects', 'listProjects', 'List projects', 'viewer', {
    query: q(),
    response: page(project),
  });
  d('POST', '/projects', 'createProject', 'Create project', 'operator', {
    body: createProject,
    response: project,
    status: 201,
    idempotent: true,
  });
  d('GET', '/projects/{id}', 'getProject', 'Project detail', 'viewer', { response: project });
  d('PATCH', '/projects/{id}', 'patchProject', 'Update project', 'operator', {
    body: createProject.partial(),
    response: project,
    ifMatch: true,
  });
  d('DELETE', '/projects/{id}', 'deleteProject', 'Delete project', 'admin', {
    status: 204,
    ...later(),
  });
}

{
  const d = def('Backends');
  d(
    'GET',
    '/backends',
    'listBackends',
    'Registered backends (A2A wrappers) with options, env and prerequisites',
    'viewer',
    { query: q(), response: page(backendDescriptor) },
  );
  d('GET', '/backends/{id}', 'getBackend', 'Backend descriptor', 'viewer', {
    response: backendDescriptor,
  });
  d('GET', '/backends/{id}/models', 'getBackendModels', 'The models an agent can use', 'viewer', {
    response: backendModels,
    description:
      'What the provider lists for the account agents run with, as the server and the machines the caller connected found it. Where no machine has a list, names that should work, and why. Any other name the provider accepts works too.',
  });
  d(
    'POST',
    '/backends/{id}/models/refresh',
    'refreshBackendModels',
    'Ask the provider for its models again',
    'author',
    {
      response: backendModels,
      description:
        'Has the server and the machines the caller connected ask the provider again now, and answers with what it said. It takes a few seconds, and sends nothing to a model.',
    },
  );
  d(
    'POST',
    '/backends/{id}/check',
    'checkBackend',
    'Run the backend prerequisite checks (krama doctor)',
    'operator',
    { response: backendCheckResult, ...later() },
  );
}

// ---- D. Fleet --------------------------------------------------------------
{
  const d = def('Fleet');
  d('GET', '/agents', 'listAgents', 'Running instances', 'viewer', {
    query: q({ status: str, role: str, runId: str }),
    response: page(agent),
  });
  d('POST', '/agents', 'spawnAgent', 'Spawn an instance', 'operator', {
    body: z.object({ definitionId: z.string(), overrides: generic.optional() }),
    response: agent,
    status: 201,
  });
  d('GET', '/agents/{id}', 'getAgent', 'Instance detail', 'viewer', { response: agent });
  d('DELETE', '/agents/{id}', 'stopAgent', 'Stop and remove', 'operator', { status: 204 });
  d('POST', '/agents/{id}/restart', 'restartAgent', 'Restart', 'operator', { response: agent });
  d('GET', '/agents/{id}/health', 'getAgentHealth', 'Health', 'viewer', {
    response: health.pick({ status: true }),
  });
  d('GET', '/agents/{id}/card', 'getAgentCard', 'A2A agent card', 'viewer', { response: generic });
  d('POST', '/agents/{id}/messages', 'sendAgentMessage', 'Playground chat (audited)', 'operator', {
    body: z.object({ text: z.string(), contextId: str }),
    response: z.object({ messageId: z.string() }),
    status: 202,
  });
  d(
    'GET',
    '/agents/{id}/messages/{mid}/events',
    'streamAgentMessage',
    'Stream the response with sideband events',
    'operator',
    { response: page(eventEnvelope), stream: true },
  );
  d('GET', '/agents/{id}/sessions', 'listAgentSessions', 'Contexts held', 'operator', {
    response: genericPage,
    ...later(),
  });
  d('POST', '/agents/match', 'matchAgents', 'Ranked candidates', 'viewer', {
    body: agentMatchRequest,
    response: agentMatchResult,
  });
  d('GET', '/fleet/capacity', 'getFleetCapacity', 'Used and max per backend', 'viewer', {
    response: z.object({
      used: z.number(),
      max: z.number(),
      backends: z.array(
        z.object({
          wrapper: z.string(),
          used: z.number(),
          healthy: z.boolean(),
          costToday: z.number().nullable(),
        }),
      ),
    }),
  });
}

// ---- E. Knowledge ----------------------------------------------------------
{
  const d = def('Memory');
  d('GET', '/memory/records', 'listMemoryRecords', 'Search and list records', 'viewer', {
    query: q({ scope: str, scopeId: str, type: str, status: str, trust: str, tag: str }),
    response: page(memoryRecord),
  });
  d('POST', '/memory/records', 'createMemoryRecord', 'Human-authored record', 'operator', {
    body: generic,
    response: memoryRecord,
    status: 201,
    ...later(),
  });
  d('GET', '/memory/records/{id}', 'getMemoryRecord', 'Record with provenance', 'viewer', {
    response: memoryRecord,
  });
  d('PATCH', '/memory/records/{id}', 'patchMemoryRecord', 'Edit', 'operator', {
    body: generic,
    response: memoryRecord,
    ifMatch: true,
    ...later(),
  });
  d('POST', '/memory/records/{id}/expire', 'expireMemoryRecord', 'Expire now', 'operator', {
    response: memoryRecord,
    ...later(),
  });
  d('DELETE', '/memory/records/{id}', 'forgetMemoryRecord', 'Forget (audited)', 'operator', {
    status: 204,
    ...later(),
  });
  d('GET', '/memory/scopes', 'listMemoryScopes', 'Scopes with stats', 'viewer', {
    response: z.object({ items: z.array(memoryScope) }),
  });
  d('POST', '/memory/export', 'exportMemory', 'Export as PAM', 'operator', {
    ...asyncOp,
    ...later(),
  });
  d('POST', '/memory/import', 'importMemory', 'Import a PAM file as proposals', 'operator', {
    ...asyncOp,
    ...later(),
  });
  d('POST', '/memory/consolidate', 'consolidateMemory', 'Run consolidation now', 'operator', {
    ...asyncOp,
    ...later(),
  });
  d(
    'GET',
    '/memory/proposals',
    'listMemoryProposals',
    'Alias of /decisions?kind=memory',
    'viewer',
    { response: page(decision) },
  );
}
{
  const d = def('Skills');
  d('GET', '/skills', 'listSkills', 'Installed skills', 'viewer', {
    query: q({ risk: str, validation: str }),
    response: page(skill),
    ...later(),
  });
  d('GET', '/skills/{id}', 'getSkill', 'Skill detail', 'viewer', { response: skill, ...later() });
  d('POST', '/skills/validate', 'validateSkill', 'Validate against the spec', 'author', {
    body: generic,
    response: generic,
    ...later(),
  });
}

// ---- F. Automation, governance --------------------------------------------
{
  const d = def('Schedules');
  d('GET', '/schedules', 'listSchedules', 'List schedules', 'operator', {
    query: q({ status: str }),
    response: page(schedule),
  });
  d('POST', '/schedules', 'createSchedule', 'Create schedule', 'operator', {
    body: generic,
    response: schedule,
    status: 201,
    idempotent: true,
    ...later(),
  });
  d('GET', '/schedules/{id}', 'getSchedule', 'Schedule detail', 'operator', { response: schedule });
  d('PATCH', '/schedules/{id}', 'patchSchedule', 'Update schedule', 'operator', {
    body: generic,
    response: schedule,
    ifMatch: true,
  });
  d('DELETE', '/schedules/{id}', 'deleteSchedule', 'Delete schedule', 'operator', { status: 204 });
  d('POST', '/schedules/{id}/pause', 'pauseSchedule', 'Pause', 'operator', { response: schedule });
  d('POST', '/schedules/{id}/resume', 'resumeSchedule', 'Resume', 'operator', {
    response: schedule,
  });
  d('POST', '/schedules/{id}/fire', 'fireSchedule', 'Fire now', 'operator', {
    response: run,
    status: 201,
    ...later(),
  });
  d('GET', '/schedules/{id}/runs', 'listScheduleRuns', 'History', 'viewer', {
    query: q(),
    response: page(run),
    ...later(),
  });
  d('POST', '/schedules/preview', 'previewSchedule', 'Next N fire times', 'operator', {
    body: z.object({ trigger: generic, count: z.number().optional() }),
    response: z.object({ fireTimes: z.array(z.iso.datetime()) }),
    ...later(),
  });
  d(
    'POST',
    '/triggers/webhooks/{token}',
    'receiveWebhook',
    'Inbound webhook (signature-verified)',
    'public',
    {
      body: generic,
      response: webhookReceipt,
      status: 202,
      description: [
        "Starts a run of a webhook schedule. `{token}` is the id of the schedule (`sch_...`); there is no bearer token, the caller proves it holds the schedule's secret by signing the request. The body is the raw bytes as signed, up to 256 KiB; JSON objects become the run's trigger data.",
        '',
        'Krama\'s scheme: send `x-krama-timestamp` (unix seconds) and `x-krama-signature: sha256=<hex of HMAC-SHA256(secret, timestamp + "." + rawBody)>`. A timestamp more than 5 minutes from the server clock is refused with 401.',
        '',
        'GitHub-style senders may sign the body alone with `x-hub-signature-256: sha256=<hex of HMAC-SHA256(secret, rawBody)>`. That carries no timestamp, so the delivery must be named with `x-github-delivery` or `x-krama-delivery`, or the call is refused with 400.',
        '',
        'A delivery is accepted once: it is identified by `x-krama-delivery`, else `x-github-delivery`, else the SHA-256 of timestamp and body, and remembered for 24 hours. A repeat answers 200 `{ "outcome": "duplicate" }` and starts nothing. A call that is accepted but starts no run (the schedule is paused, a run is still open, the run could not be created) answers 202 with that outcome and does not use the delivery up, so the sender may retry.',
        '',
        'A wrong or missing signature, an unknown id, a schedule that is not a webhook one, and a schedule whose secret is not set all answer the same 401.',
      ].join('\n'),
      headers: [
        {
          name: 'x-krama-timestamp',
          description: 'Unix seconds when the sender signed. Required with `x-krama-signature`.',
        },
        {
          name: 'x-krama-signature',
          description: '`sha256=<hex>` of HMAC-SHA256(secret, timestamp + "." + rawBody).',
        },
        {
          name: 'x-hub-signature-256',
          description:
            'GitHub-style `sha256=<hex>` of HMAC-SHA256(secret, rawBody). Used when `x-krama-signature` is absent; needs a delivery id.',
        },
        {
          name: 'x-krama-delivery',
          description: 'An id the sender chooses for this delivery, 1 to 128 printable characters.',
        },
        {
          name: 'x-github-delivery',
          description: "GitHub's delivery id; read when `x-krama-delivery` is absent.",
        },
      ],
      alsoResponds: [
        {
          status: 200,
          description:
            'A delivery that was already accepted: `outcome` is `duplicate`, nothing was started.',
          schema: webhookReceipt,
        },
        {
          status: 400,
          description:
            'A GitHub-style signature with no delivery id, or a delivery id that is not 1 to 128 printable characters.',
        },
        {
          status: 401,
          description:
            'The signature is missing or wrong, the schedule is unknown, or the timestamp is not within 5 minutes of the server clock.',
        },
        { status: 413, description: 'The body is larger than 256 KiB.' },
      ],
      ...later(),
    },
  );
}
{
  const d = def('Governance');
  d('GET', '/sources', 'listSources', 'Git sources and trust', 'admin', {
    response: page(source),
    ...later(),
  });
  d('GET', '/permissions', 'listPermissions', 'What each pack, skill or agent holds', 'admin', {
    response: page(grantedPermission),
  });
  d('DELETE', '/permissions/{id}', 'revokePermission', 'Revoke', 'admin', { status: 204 });
  d('GET', '/budgets', 'listBudgets', 'Budgets by scope', 'admin', {
    response: z.object({ items: z.array(budget) }),
  });
  d('PUT', '/budgets/{scopeType}/{id}', 'putBudget', 'Set a budget', 'admin', {
    body: budget.pick({ max: true, period: true }),
    response: budget,
  });
  d('GET', '/usage', 'getUsage', 'Spend and usage report, multi-unit', 'operator', {
    query: z.object({ groupBy: str, from: str, to: str }),
    response: usageReport,
  });
  d(
    'GET',
    '/orgs/{orgId}/usage',
    'getOrgUsage',
    "An organisation's usage against its limits",
    'any',
    {
      response: orgUsage,
      description:
        "Open to an administrator of the organisation and to a platform administrator. Counters are kept as work happens, so this never scans runs or files. `limits` is what applies; `overrides` is what was set for this organisation; the rest follows the deployment's defaults.",
    },
  );
  d('PUT', '/orgs/{orgId}/quotas', 'setOrgQuotas', "Set an organisation's limits", 'any', {
    body: setQuotas,
    response: orgUsage,
    description:
      'Platform administrators only. Replaces what was set for the organisation: a quota left out follows the default, `null` is no limit. Raising the concurrent-runs limit starts queued runs at once.',
  });
  d(
    'GET',
    '/orgs/{orgId}/sandboxes',
    'getOrgSandboxes',
    "An organisation's sandboxes and warm pool",
    'any',
    {
      response: orgSandboxes,
      description:
        'Open to an administrator of the organisation and to a platform administrator. Says which sandbox tier the organisation chose and whether the platform offers the dense tier, and where the pool stands: warm, active and pending sandboxes and the target the pool is sized to. Counts only; no run and no pod is named.',
    },
  );
  d(
    'PUT',
    '/orgs/{orgId}/sandboxes',
    'setOrgSandboxes',
    "Choose an organisation's sandbox tier or class",
    'any',
    {
      body: setOrgSandboxes,
      response: orgSandboxes,
      description:
        'An administrator of the organisation may choose the tier (`dense` only where the platform offers it for the organisation; it never mixes organisations). Only a platform administrator sets the class. The choice applies to runs that start afterwards; a run keeps the sandbox it has.',
    },
  );
  d('GET', '/audit', 'listAudit', 'Audit log', 'admin', {
    query: q({ actor: str, action: str, from: str, to: str }),
    response: page(auditEntry),
  });
  d('GET', '/allowed-backends', 'listAllowedBackends', 'Backends the platform may use', 'admin', {
    response: z.object({ items: z.array(z.object({ wrapper: z.string(), allowed: z.boolean() })) }),
  });
}

// ---- Transcript (M5.5) -------------------------------------------------------
{
  const d = def('Transcript');
  /** Unclipped, so it holds everything the agents saw and did: `operator` and above (ADR-0014). */
  d(
    'GET',
    '/runs/{id}/transcript',
    'listTranscript',
    'Everything said and done in a run, lossless, oldest first',
    'operator',
    {
      query: z.object({
        after: str,
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        kind: str,
        agent: str,
        phase: str,
      }),
      response: z.object({
        items: z.array(auditRecord),
        /** Pass as `after` for the next page; absent on the last page. */
        nextCursor: z.string().optional(),
        /** The chain's last position and hash now, to compare against an export or a seal. */
        head: z.object({ seq: z.number().int(), hash: z.string() }).optional(),
      }),
      ...later(),
    },
  );
  d(
    'GET',
    '/runs/{id}/transcript/blobs/{sha256}',
    'getTranscriptBlob',
    'A body too large to keep inline, by its content hash',
    'operator',
    { ...later() },
  );
  d(
    'GET',
    '/runs/{id}/transcript/verify',
    'verifyTranscript',
    'Recompute the run chain and its blob hashes and report the first break',
    'operator',
    {
      response: auditVerifyResult,
      description:
        "Also checks the run's latest seal on the control chain (written when the run ends): a transcript cut short at the end, even with its stored head moved back, fails with `seal_mismatch`.",
      ...later(),
    },
  );
  d(
    'GET',
    '/runs/{id}/transcript/export',
    'exportTranscript',
    'The whole transcript as a bundle that verifies on its own',
    'operator',
    {
      description:
        'A gzipped tar (`application/gzip`): `manifest.json` (counts, first and last position and hash, the chain head and the seal when it was made, time span, versions, capture gaps), `transcript.ndjson` (every record in order, one canonical JSON record per line) and `blobs/<sha256>` for each body kept by hash. Check it with `POST /audit/verify` or `krama audit verify <file>`.',
      ...later(),
    },
  );
}
{
  const d = def('Platform');
  d('GET', '/audit/export', 'exportAudit', 'The control audit, as a bundle', 'admin', {
    query: z.object({ from: str, to: str }),
    description:
      'The control chain (who did what) between `from` and `to` (inclusive, ISO 8601; either may be left out), as the same gzipped bundle a transcript export is, with `control.ndjson`. A range verifies on its own from the hash its first record follows; checked with `POST /audit/verify` it is also matched against this server.',
    ...later(),
  });
  d('POST', '/audit/verify', 'verifyAuditBundle', 'Verify an exported bundle', 'operator', {
    description:
      'The request body is a bundle from `exportTranscript` or `exportAudit`. Recomputes every record hash, the links between records, the positions, the blob hashes and the manifest, and reports the first break. A run bundle is also checked against the seal in it; when this server holds the chain, the bundle is matched against it too (`anchored`).',
    rawBody: { description: 'The bundle, as exported (gzipped tar, or the tar itself).' },
    response: auditBundleVerifyResult,
    ...later(),
  });
}

// ---- Workspace changes (M13.3f) ----------------------------------------------
{
  const d = def('Workspaces');
  d(
    'GET',
    '/runs/{id}/changes',
    'listRunChanges',
    'What each agent turn changed in its workspace, oldest first',
    'viewer',
    {
      query: z.object({
        step: str,
        agent: str,
        after: str,
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }),
      response: z.object({
        items: z.array(runChangeSet),
        /** Pass as `after` for the next page; absent on the last page. */
        nextCursor: z.string().optional(),
      }),
      description:
        "Recorded from what the runner uploaded after each turn: the files that changed and how, with the hash and size of each, and the content (or its hash only) of changed files up to the runner's size limit. Read the content with `getRunChangeContent`.",
      ...later(),
    },
  );
  d(
    'GET',
    '/runs/{id}/changes/content/{sha256}',
    'getRunChangeContent',
    'The content of a changed file, or the diff of a turn, by its hash',
    'viewer',
    {
      description:
        'Only content that a change set of this run names. Text, served as an attachment; a file that went up as a hash only is read from the machine through the workspace routes while it is online.',
      ...later(),
    },
  );
}

// ---- The tool catalogue ------------------------------------------------------
{
  // Anyone in the organisation looks; an `author` asks what to put on an agent; adding, allowing, blocking, changing and
  // removing are an `admin`'s, and never an agent's. Like the Studio it serves, it is not part of the first cut of the web
  // app; the mock server answers them with sample tools so the Tools pages work under `pnpm dev:ui`.
  const tools = def('Tools');
  const d: typeof tools = (method, path, operationId, summary, perm, o = {}) =>
    tools(method, path, operationId, summary, perm, later(o));
  d('GET', '/tools', 'listTools', 'The tools agents may be given', 'viewer', {
    // `q`: words for what the tool is for, matched against its name, purpose and purposes.
    query: q({ status: toolStatus.optional(), origin: toolOrigin.optional() }),
    response: page(tool),
    description:
      "Krama's own tools, the reviewed ones that ship with it and the ones this organisation added, each with what it is for, what it can do, what it needs and whether it is allowed here. Nothing is allowed by being listed. An empty answer to a search means no tool fits: say so, and do not make one up.",
  });
  d('GET', '/tools/{id}', 'getTool', 'One tool, where it can run and who uses it', 'viewer', {
    response: toolDetail,
    description:
      'Adds, for each place agents run here (this server, each runner, the hosted sandbox), whether the tool can run there and what is missing, and the agents that have it.',
  });
  d('POST', '/tools', 'addTool', 'Add a tool from outside', 'admin', {
    body: addTool,
    response: tool,
    status: 201,
    description:
      'A package at an exact version, or a server at an address, with what it reaches and what it can do as declared by the person adding it. It is a candidate until an administrator allows it; with `allow: true` it is allowed in the same step, as described, and both are recorded. An id that exists is `409`.',
  });
  d('PATCH', '/tools/{id}', 'updateTool', 'Allow, block, or change a tool', 'admin', {
    body: updateTool,
    response: tool,
    description:
      "Allowing pins the tool's description as it is now, with its hosts and secrets. A newer description is not used until it is allowed again. A tool Krama needs cannot be blocked.",
  });
  d('DELETE', '/tools/{id}', 'removeTool', 'Remove a tool the organisation added', 'admin', {
    status: 204,
    description:
      'Only a tool this organisation added. Agents that already have it keep their own copy; block it to have them told.',
  });
  d('POST', '/tools/{id}/render', 'renderTool', 'What to put on an agent for this tool', 'author', {
    body: renderTool,
    response: renderedTool,
    description:
      "The entry for the `mcp` block of an agent on the named backend, written from the tool's one description. Only for a tool that is allowed. Nothing here is a secret's value. With `os: windows` a tool started through `npx` (or another command shim) is written as `cmd /c npx ...`.",
  });
}

// ---- The agent catalogue -----------------------------------------------------
{
  // The agent pool, found by purpose. Anyone in the organisation looks; allowing and blocking are an `admin`'s, and never
  // an agent's. Installing, updating and removing an agent stay on `/agent-definitions`.
  const agents = def('Agent catalogue');
  const d: typeof agents = (method, path, operationId, summary, perm, o = {}) =>
    agents(method, path, operationId, summary, perm, later(o));
  d('GET', '/agent-catalogue', 'listCatalogueAgents', 'Find an agent by what it is for', 'viewer', {
    // `q`: plain words for the work ("something that reviews contracts"). The answer is ranked, best first.
    query: q({
      status: toolStatus.optional(),
      origin: catalogueAgentOrigin.optional(),
      kind: catalogueAgentKind.optional(),
    }),
    response: catalogueAgentPage,
    description:
      'Every agent this organisation has: the reviewed agents that ship with Krama, the agents it installed from git, the ones made here and kept in its git home, and the agents found in its packs. Each says what it is for, what it needs, what it can change, whether it is allowed here, and its `kind`: `independent` (a place of its own in git or at an address, so any pack can use it by reference) or `part_of_pack` (written inside one pack, named in `partOf`; listed to be read and never offered to another pack). Nothing is allowed by being listed. With `q` the answer is ranked and each agent says why it fits. An empty answer means no agent fits, and `note` says so: say that, and have a new agent made; do not make one up.',
  });
  d(
    'GET',
    '/agent-catalogue/{id}',
    'getCatalogueAgent',
    'One agent, where it can run and who uses it',
    'viewer',
    {
      response: catalogueAgentDetail,
      description:
        'Adds, for each place agents run here (this server, each runner, the hosted sandbox), whether the agent can run there and what is missing, and the teams that have it. An installed agent has a `/` in its id: send it encoded (`role%2Fvariant`).',
    },
  );
  d('PATCH', '/agent-catalogue/{id}', 'updateCatalogueAgent', 'Allow or block an agent', 'admin', {
    body: updateCatalogueAgent,
    response: catalogueAgent,
    description:
      'Allowing a reviewed agent pins it at the version it has now; a newer one is not used until it is allowed again. Blocking stops an agent being added to teams; teams that already have it keep their own copy.',
  });
}

// ---- The git home ------------------------------------------------------------
{
  // Where what is made in the app is kept in git. An administrator names the repositories; the app commits when a person
  // confirms and then pushes, and anyone who authors can see whether that worked and try it again.
  const home = def('Git home');
  const d: typeof home = (method, path, operationId, summary, perm, o = {}) =>
    home(method, path, operationId, summary, perm, later(o));
  d('GET', '/git-home', 'getGitHome', 'The repositories what is made here is kept in', 'author', {
    response: gitHome,
    description:
      'Each repository with its address, branch, the name of the secret it is pushed with (never the secret), and whether what was committed has reached the remote: `pushed`, `committed_not_pushed`, or `push_failed` with the reason. A repository is shared: it holds many agents (`agents/<name>/<backend>/`) and many packs (`packs/<name>/`).',
  });
  d(
    'PUT',
    '/git-home/repositories/{name}',
    'setGitHomeRepository',
    'Add or change a repository of the git home',
    'admin',
    {
      body: setGitHomeRepository,
      response: gitHomeRepository,
      description:
        'The address is https or ssh and holds no user name and no token: an address with one is refused. `credential` names a secret of this organisation that holds the token to push with; it is used for an https address, and an ssh address uses the key of the machine Krama runs on. The first repository is the default.',
    },
  );
  d(
    'DELETE',
    '/git-home/repositories/{name}',
    'removeGitHomeRepository',
    'Stop using a repository',
    'admin',
    {
      status: 204,
      description:
        'Refused (`409`) while it holds commits that were not pushed, so nothing that was made is lost: push first. Packs that refer to it keep their references.',
    },
  );
  d(
    'POST',
    '/git-home/repositories/{name}/push',
    'pushGitHomeRepository',
    'Push what was committed',
    'author',
    {
      response: gitHomeRepository,
      description:
        'Sends the commits kept on this instance to the remote, and answers with the state afterwards. What the remote has that this instance does not is fetched and joined first; nothing is ever forced. A push that fails is an answer (`push_failed` with the reason), not an error, and can be tried again: the commits stay. A push that did not work is also tried again by the app itself, waiting longer each time up to a limit (`push.retry`); asking here starts that over.',
    },
  );
  d(
    'GET',
    '/git-home/repositories/{name}/contents',
    'getGitHomeContents',
    'What a repository of the git home holds',
    'author',
    {
      response: gitHomeContents,
      description:
        'The agents (`agents/<name>/<backend>/`) and packs (`packs/<name>/`) kept in the repository, each with the newest commit that changed it, as this instance has them.',
    },
  );
  d(
    'DELETE',
    '/git-home/repositories/{name}/packs/{pack}',
    'removeGitHomePack',
    'Remove a pack from the git home',
    'author',
    {
      response: gitHomeWrite,
      description:
        "Commits the removal of `packs/<pack>/` and pushes it, answering with the commit and the push's state. Refused (`409`) while an installed pack is installed from that directory, saying which. A Studio pack kept there stops being kept there; its draft and versions stay. The history keeps every earlier commit, so a pack that pinned one still reads it.",
    },
  );
  d('GET', '/git-home/agents/{id}', 'getGitHomeAgent', 'An agent of the git home', 'author', {
    response: gitHomeAgent,
    description:
      'An independent agent kept in the git home, by its id in the agent catalogue: its config, its instructions, its files, and the packs that use it with the commit each pins and whether a newer one exists.',
  });
  d(
    'PUT',
    '/git-home/agents/{id}',
    'editGitHomeAgent',
    'Change an agent of the git home',
    'author',
    {
      body: editGitHomeAgent,
      response: gitHomeAgentChangeResult,
      description:
        "Commits a change to the agent's directory, by the person, and pushes it; the answer has the diff, the commit and the push's state. With `preview` it gives the diff and writes nothing. Refused (`412`) when the agent was changed since `expectedSha`, and when the config would hold something shaped like a credential. Packs keep the commit they pin until they are moved to the new one (`/update`).",
    },
  );
  d(
    'POST',
    '/git-home/agents/{id}/update',
    'updateGitHomeAgentUses',
    'Move the packs that use an agent to its newest commit',
    'author',
    {
      body: updateGitHomeAgentUses,
      response: gitHomeAgentUpdateResult,
      description:
        "One step for 'update available': each pack made in the Studio that pins an older commit of the agent is moved to `to` (absent: the newest), as a save of its draft that keeps everything else the pack says about the agent. With `preview` it gives what changed in the agent and moves nothing. An installed pack is not moved here (`skipped`): it moves with a new version of its own.",
    },
  );
  d(
    'DELETE',
    '/git-home/agents/{id}',
    'removeGitHomeAgent',
    'Remove an agent from the git home',
    'author',
    {
      response: gitHomeWrite,
      description:
        "Commits the removal of the agent's directory and pushes it, answering with the commit and the push's state. Refused (`409`) while a pack, an installed agent or a run still uses it, saying which: take it out of those packs, or bring it back into them, first. The history keeps every earlier commit.",
    },
  );
}

/** Every route the platform exposes under `/api/v1`. */
export const ROUTES: readonly RouteDef[] = routes;
export const CUT1_ROUTES: readonly RouteDef[] = routes.filter((r) => r.cut1);

export const fullPath = (r: Pick<RouteDef, 'path'>): string => `${API_BASE_PATH}${r.path}`;
