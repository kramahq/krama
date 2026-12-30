import { createHash, randomUUID } from 'node:crypto';
import {
  type CheckMachine,
  ORG_LOCAL,
  type ActivityItem,
  type Agent,
  type Artifact,
  type Decision,
  type OrgSandboxes,
  type OrgUsage,
  type Pack,
  type PackSandbox,
  type PackSandboxSetting,
  type QuotaLimits,
  type OrgMember,
  type OrgSecretView,
  type Run,
  type RunCost,
  type Schedule,
  type Spend,
} from '@kramahq/contract';
import type { FastifyReply } from 'fastify';
import type { EventBus } from './bus.js';
import {
  controlRun,
  deferDecision,
  followUpRun,
  reassignDecision,
  resolveDecision,
  touchRun,
} from './effects.js';
import { ProblemError, notFound } from './problems.js';
import { backendModels, checkServerHealth, machinesHealth } from './health.js';
import type { MockState } from './state.js';
import { rolloutView, rulesOf, runnerWithUpdate, validateSettingsPatch } from './runner-updates.js';
import { mockCatalog } from './catalog.js';
import { mockTools } from './tools.js';

interface Req {
  params: Record<string, string>;
  query: Record<string, string>;
  body: any;
  headers: Record<string, string | string[] | undefined>;
}
export type Handler = (req: Req, reply: FastifyReply) => unknown;

export interface Ctx {
  state: MockState;
  bus: EventBus;
  autoProgress: boolean;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The text bodies a run's change set names, by hash: the workspace files and the patch. */
function changeBodies(s: MockState): Map<string, string> {
  const out = new Map<string, string>();
  for (const body of Object.values(s.workspaceFiles)) out.set(sha256(body), body);
  const patch = Buffer.from(s.artifactContent.get('art_patch')?.body ?? '').toString();
  out.set(sha256(patch), patch);
  return out;
}

function changeSet(s: MockState, runId: string) {
  const paths = Object.keys(s.workspaceFiles).slice(0, 3);
  const patch = Buffer.from(s.artifactContent.get('art_patch')?.body ?? '').toString();
  const at = new Date().toISOString();
  return {
    id: `rec_${runId}`,
    seq: 1,
    at,
    runId,
    agent: { id: 'agt_mock', role: 'developer' },
    workspaceId: 'ws_main',
    turn: {
      turnId: 'trn_mock0001',
      startedAt: at,
      endedAt: at,
      state: 'completed',
      endedBy: 'task_state' as const,
    },
    method: 'git' as const,
    files: paths.map((path) => {
      const body = s.workspaceFiles[path]!;
      return {
        path,
        change: 'modified' as const,
        size: body.length,
        sha256: sha256(body),
        binary: false,
        body: { sha256: sha256(body), size: body.length },
      };
    }),
    omittedFiles: 0,
    ...(patch ? { patch: { sha256: sha256(patch), size: patch.length, truncated: false } } : {}),
    limits: { maxFileBytes: 1024 * 1024 },
  };
}

const OPEN: Run['status'][] = [
  'planning',
  'running',
  'paused',
  'awaiting_decision',
  'waiting',
  'blocked',
  'interrupted',
];
const openRuns = (s: MockState): number => s.runs.filter((r) => OPEN.includes(r.status)).length;

/** The mock holds one organisation and leaves it unlimited until a limit is set, like a local install. */
function noSandboxes(orgId: string): OrgSandboxes {
  if (orgId !== ORG_LOCAL) throw notFound('Organisation', orgId);
  return {
    orgId: ORG_LOCAL,
    hosted: false,
    tier: 'run',
    effectiveTier: 'run',
    denseAllowed: false,
    classes: [],
    warm: { supported: false, count: 0, target: 0 },
    active: 0,
    pending: 0,
    queuedRuns: 0,
    canChooseTier: false,
    canEditClass: false,
  };
}

function orgUsage(s: MockState, orgId: string): OrgUsage {
  if (orgId !== ORG_LOCAL) throw notFound('Organisation', orgId);
  const limits: QuotaLimits = {
    concurrentRuns: null,
    runsPerDay: null,
    sandboxMinutesPerMonth: null,
    storageBytes: null,
    runners: null,
    ...s.quotas,
  };
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  return {
    orgId: ORG_LOCAL,
    limits,
    overrides: s.quotas,
    usage: {
      concurrentRuns: openRuns(s),
      runsPerDay: s.runs.filter((r) => r.createdAt.startsWith(today)).length,
      sandboxMinutesPerMonth: 0,
      storageBytes: s.artifacts.reduce((n, a) => n + a.size, 0),
      runners: 0,
    },
    queuedRuns: s.runs.filter((r) => r.status === 'queued').length,
    period: { day: today, month: today.slice(0, 7) },
    storageCovers: ['artifacts', 'snapshots'],
    canEdit: true,
  };
}

const page = <T>(items: T[], q: Record<string, string | undefined>) => {
  const limit = Math.min(Number(q.limit ?? 50) || 50, 200);
  const start = Number(q.cursor ?? 0) || 0;
  const slice = items.slice(start, start + limit);
  return {
    items: slice,
    total: items.length,
    ...(start + limit < items.length ? { nextCursor: String(start + limit) } : {}),
  };
};

const csv = (v?: string) =>
  v
    ? v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : [];
const sortBy = <T extends Record<string, any>>(items: T[], sort?: string): T[] => {
  if (!sort) return items;
  const desc = sort.startsWith('-');
  const key = sort.replace(/^-/, '');
  return [...items].sort(
    (a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (desc ? -1 : 1),
  );
};
const textMatch = (q: string | undefined, ...fields: (string | undefined)[]) =>
  !q || fields.some((f) => f?.toLowerCase().includes(q.toLowerCase()));

const find = <T extends { id: string }>(list: T[], id: string, what: string): T => {
  const x = list.find((i) => i.id === id);
  if (!x) throw notFound(what, id);
  return x;
};

/** A schedule with its version in the body and the `ETag`, as the server answers. */
const versioned = (reply: { header(k: string, v: string): unknown }, x: Schedule): Schedule => {
  const version = x.version ?? 1;
  reply.header('etag', `"v${version}"`);
  return { ...x, version };
};

const spendSum = (items: Spend[]): Spend => {
  if (items.length === 0 || items.every((i) => i === null)) return null;
  return {
    amount: Math.round(items.reduce((a, i) => a + (i?.amount ?? 0), 0) * 100) / 100,
    currency: 'USD',
  };
};

const runCost = (s: MockState, run: Run): RunCost => {
  const byPhase = (run.phases ?? []).map((p) => ({
    key: p.id,
    label: p.label,
    cost: p.cost ?? null,
    usage: [],
  }));
  const runSteps = s.steps.filter((x) => x.runId === run.id);
  const group = (keyOf: (x: (typeof runSteps)[number]) => string) => {
    const m = new Map<string, typeof runSteps>();
    for (const st of runSteps) m.set(keyOf(st), [...(m.get(keyOf(st)) ?? []), st]);
    return [...m].map(([key, items]) => ({
      key,
      label: key,
      cost: spendSum(items.map((i) => i.cost ?? null)),
      usage: items.flatMap((i) => i.usage ?? []),
    }));
  };
  return {
    total: run.budget.spent,
    usage: runSteps.flatMap((x) => x.usage ?? []),
    byPhase,
    byAgent: group((x) => x.agent.role),
    byBackend: group((x) => x.agent.backend),
    byTool: s.activity
      .filter((a) => a.runId === run.id && a.toolName)
      .map((a) => ({ key: a.toolName!, label: a.toolName!, cost: a.cost ?? null, usage: [] })),
  };
};

const tree = (s: MockState, dir: string) => {
  const prefix = dir ? `${dir.replace(/\/$/, '')}/` : '';
  const seen = new Map<
    string,
    { name: string; path: string; type: 'file' | 'dir'; size?: number }
  >();
  for (const [path, body] of Object.entries(s.workspaceFiles)) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const [head, ...more] = rest.split('/');
    if (!head) continue;
    seen.set(
      head,
      more.length
        ? { name: head, path: `${prefix}${head}`, type: 'dir' }
        : { name: head, path, type: 'file', size: body.length },
    );
  }
  return [...seen.values()].sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
  );
};

const mediaTypeOf = (path: string) =>
  path.endsWith('.ts')
    ? 'text/typescript; charset=utf-8'
    : path.endsWith('.json')
      ? 'application/json'
      : path.endsWith('.md')
        ? 'text/markdown; charset=utf-8'
        : 'text/plain; charset=utf-8';

const sendBytes = (req: Req, reply: FastifyReply, body: Buffer, mediaType: string) => {
  reply.header('accept-ranges', 'bytes').type(mediaType);
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (!range) return reply.send(body);
  const start = range[1] ? Number(range[1]) : Math.max(body.length - Number(range[2]), 0);
  const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
  if (start > end || start >= body.length)
    return reply.code(416).header('content-range', `bytes */${body.length}`).send();
  return reply
    .code(206)
    .header('content-range', `bytes ${start}-${end}/${body.length}`)
    .send(body.subarray(start, end + 1));
};

export function buildHandlers({ state: s, bus, autoProgress }: Ctx): Record<string, Handler> {
  /** Runs created under an `Idempotency-Key`, so a repeat returns the first one. */
  const idempotentRuns = new Map<string, Run>();
  const run = (id: string) => find(s.runs, id, 'Run');
  const filtered = <T>(
    items: T[],
    q: Record<string, string>,
    test: (i: T, q: Record<string, string>) => boolean,
  ) => page(sortBy(items.filter((i) => test(i, q)) as any[], q.sort) as T[], q);

  const emitAudit = (action: string, subject: { type: string; id: string }) => {
    s.audit.unshift({
      id: `aud_${s.seq}`,
      at: new Date().toISOString(),
      actor: { type: 'user', id: 'u_priya', name: 'Priya' },
      action,
      subject,
    });
    bus.emit('audit.recorded', subject, { action });
  };

  const pendingOp = (type: string, result: Record<string, unknown>, delayMs = 500) => {
    const id = `op_${Date.now().toString(36)}${s.operations.size}` as const;
    const op = {
      id,
      type,
      status: 'running' as const,
      progress: 0,
      startedAt: new Date().toISOString(),
      links: { self: { href: `/api/v1/operations/${id}` } },
    };
    s.operations.set(id, op);
    const done = () => {
      Object.assign(op, {
        status: 'succeeded',
        progress: 1,
        result,
        endedAt: new Date().toISOString(),
      });
      bus.emit('operation.succeeded', { type: 'operation', id }, { operationId: id, progress: 1 });
    };
    if (autoProgress) setTimeout(done, delayMs).unref();
    else done();
    return op;
  };

  const packSandboxes = new Map<string, PackSandboxSetting>();
  const packSandboxOf = (id: string): PackSandbox => {
    const p = find(s.packs, id, 'Pack');
    const setting = packSandboxes.get(id) ?? 'auto';
    const off = setting === 'off';
    return {
      packId: p.id,
      setting,
      canChange: true,
      resolves: [
        { where: 'this_server', sandboxed: !off, reason: 'Demo data.' },
        { where: 'hosted_run', sandboxed: setting === 'on', reason: 'Demo data.' },
        { where: 'hosted_shared', sandboxed: !off, reason: 'Demo data.' },
        { where: 'remote_runner', sandboxed: true, reason: 'Demo data.' },
      ],
    };
  };
  const secret = (name: string): OrgSecretView => {
    const x = s.secrets.find((i) => i.name === name);
    if (!x) throw notFound('Secret', name);
    return x;
  };

  const api: Record<string, Handler> = {
    // Platform
    getCapabilities: () => s.capabilities,
    getHealth: () => ({
      status: 'ok',
      version: s.capabilities.engineVersion,
      components: { store: { status: 'ok' }, agents: { status: 'ok' } },
    }),
    getMe: () => ({
      id: 'u_priya',
      name: 'Priya',
      email: 'priya@example.com',
      orgId: 'org_local',
      roles: s.capabilities.features.auth.roles,
      permissions: ['*'],
      organizations: [{ orgId: 'org_local', roles: s.capabilities.features.auth.roles }],
      preferences: { theme: 'system' },
    }),
    patchPreferences: (req) => ({
      id: 'u_priya',
      name: 'Priya',
      orgId: 'org_local',
      roles: s.capabilities.features.auth.roles,
      permissions: ['*'],
      organizations: [{ orgId: 'org_local', roles: s.capabilities.features.auth.roles }],
      preferences: req.body ?? {},
    }),
    getOperation: (req) => {
      const op = s.operations.get(req.params.id!);
      if (!op) throw notFound('Operation', req.params.id!);
      return op;
    },
    cancelOperation: (req) => {
      const op = s.operations.get(req.params.id!);
      if (!op) throw notFound('Operation', req.params.id!);
      op.status = 'canceled';
      return op;
    },

    // Runs
    createRun: (req, reply) => {
      const b = req.body;
      const key = req.headers['idempotency-key'];
      const seen = typeof key === 'string' ? idempotentRuns.get(key) : undefined;
      if (seen) {
        reply.code(201);
        return seen;
      }
      const pack = find(s.packs, b.packId, 'Pack');
      const now = new Date().toISOString();
      const id = `run_${Date.now().toString(36).toUpperCase()}`;
      // At its limit of open runs the organisation queues the new one, as the real server does.
      const max = s.quotas.concurrentRuns ?? null;
      const queued = max !== null && openRuns(s) >= max;
      const r: Run = {
        id: id as Run['id'],
        title: b.title ?? titleFromText(b.input.text) ?? pack.name,
        input: b.input,
        pack: { id: pack.id, version: pack.version, sha: pack.source.sha },
        ...(b.projectId ? { projectId: b.projectId } : {}),
        ...(b.workItem ? { workItem: b.workItem } : {}),
        status: queued ? 'queued' : 'planning',
        ...(queued
          ? {
              statusReason: `Your organisation is at its limit of ${max} active ${max === 1 ? 'run' : 'runs'}; this one starts when one finishes.`,
            }
          : {}),
        mode: b.mode ?? 'review',
        orchestrator: {
          definitionId: 'orchestrator/default',
          backend: b.orchestrator?.backend ?? 'a2a-codex',
          delegation: b.orchestrator?.delegation ?? 'native',
          ...(b.orchestrator?.model ? { model: b.orchestrator.model } : {}),
        },
        budget: {
          max: { amount: b.budget?.max ?? 40, currency: 'USD' },
          spent: null,
          warnAtPct: 80,
          onExceed: 'pause',
        },
        currentPhaseIds: [],
        pendingDecisions: 0,
        trigger: { type: 'manual' },
        labels: b.labels ?? [],
        createdBy: { type: 'user', id: 'u_priya', name: 'Priya' },
        createdAt: now,
        updatedAt: now,
        links: {},
        phases: (pack.methodology?.phases ?? []).map((t) => ({
          id: t.id,
          label: t.label,
          ...(t.kind ? { kind: t.kind } : {}),
          agentRoles: t.roles,
          dependsOn: t.dependsOn,
          status: 'pending' as const,
          iteration: 0,
        })),
      };
      s.runs.unshift(r);
      bus.emit('run.created', { type: 'run', id }, { status: r.status }, id);
      const start = () => {
        r.status = 'running';
        const first = r.phases![0];
        if (first) {
          first.status = 'active';
          first.iteration = 1;
          r.currentPhaseIds = [first.id];
        }
        touchRun(s, bus, r, 'run.planned', { phases: r.phases!.map((p) => p.id) });
      };
      if (queued) {
        // Waiting runs are left for a person to stop; the mock does not model slots opening.
      } else if (autoProgress) setTimeout(start, 1200).unref();
      else start();
      if (typeof key === 'string') idempotentRuns.set(key, r);
      reply.code(201);
      return r;
    },
    listRuns: (req) =>
      filtered(
        s.runs,
        req.query,
        (r, q) =>
          (!q.status || csv(q.status).includes(r.status)) &&
          (!q.pack || r.pack.id === q.pack) &&
          (!q.project || r.projectId === q.project) &&
          (!q.trigger || r.trigger.type === q.trigger) &&
          textMatch(q.q, r.title, r.workItem?.ref),
      ),
    getRun: (req) => {
      const r = run(req.params.id!);
      if (csv(req.query.expand).includes('phases')) return r;
      const lite: Partial<Run> = { ...r };
      delete lite.phases;
      return lite;
    },
    patchRun: (req) => {
      const r = run(req.params.id!);
      const b = req.body;
      if (b.mode) r.mode = b.mode;
      if (b.labels) r.labels = b.labels;
      if (b.title) r.title = b.title;
      if (b.budget) r.budget.max = { amount: b.budget.max, currency: 'USD' };
      touchRun(s, bus, r);
      return r;
    },
    pauseRun: (req) => controlRun(s, bus, run(req.params.id!), 'pause'),
    resumeRun: (req) =>
      controlRun(s, bus, run(req.params.id!), 'resume', undefined, req.body?.context),
    stopRun: (req) => controlRun(s, bus, run(req.params.id!), 'stop', req.body?.reason),
    followUpRun: (req) =>
      followUpRun(s, bus, run(req.params.id!), req.body.text as string, autoProgress),
    estimateRun: (req) => {
      const pack = find(s.packs, req.body.packId, 'Pack');
      return {
        phases: (pack.methodology?.phases ?? []).map((p) => ({
          id: p.id,
          label: p.label,
          agentRoles: p.roles,
          dependsOn: p.dependsOn,
        })),
        typical: {
          costUsd: pack.stats?.avgCost?.amount ?? null,
          durationSeconds: null,
          basedOnRuns: pack.stats?.runs ?? 0,
        },
      };
    },
    listPhases: (req) => ({ items: run(req.params.id!).phases ?? [] }),
    getPhase: (req) => {
      const p = (run(req.params.id!).phases ?? []).find((x) => x.id === req.params.phaseId);
      if (!p) throw notFound('Phase', req.params.phaseId!);
      return p;
    },
    listSteps: (req) =>
      page(
        s.steps.filter((x) => x.runId === req.params.id),
        req.query,
      ),
    listActivity: (req) => {
      const items: ActivityItem[] = s.activity.filter(
        (a) =>
          a.runId === req.params.id &&
          (!req.query.type || csv(req.query.type).includes(a.type)) &&
          (!req.query.agent || a.agent?.id === req.query.agent) &&
          (!req.query.phase || a.phaseId === req.query.phase),
      );
      return page(items, req.query);
    },
    getRunCost: (req) => runCost(s, run(req.params.id!)),
    getRunMemory: (req) =>
      page(
        s.memory.filter((m) => m.provenance.runId === req.params.id),
        req.query,
      ),
    listFindings: (req) => ({ items: s.findings[req.params.id!] ?? [] }),

    // Workspaces
    listWorkspaces: (req) => {
      run(req.params.id!);
      return {
        items: [
          {
            id: 'ws_main',
            mode: 'isolated',
            path: `/work/${req.params.id}`,
            agents: ['developer-1', 'developer-2', 'reviewer-1'],
          },
        ],
      };
    },
    getWorkspaceTree: (req) => ({ items: tree(s, req.query.path ?? '') }),
    getWorkspaceFile: (req, reply) => {
      const path = req.query.path ?? '';
      const body = s.workspaceFiles[path];
      if (body === undefined) throw notFound('File', path);
      return sendBytes(req, reply, Buffer.from(body), mediaTypeOf(path));
    },
    getWorkspaceGitStatus: () => ({
      branch: 'bolt-2-oauth',
      files: [
        { path: 'src/auth/clientCredentials.ts', status: 'modified' },
        { path: 'src/auth/jwt.ts', status: 'added' },
      ],
    }),
    getWorkspaceDiff: () => ({
      base: 'main',
      diff: Buffer.from(s.artifactContent.get('art_patch')?.body ?? '').toString(),
    }),

    // What each agent turn changed (M13.3f): one turn per run, made of the files this mock keeps for its workspace.
    listRunChanges: (req) => {
      const r = run(req.params.id!);
      return { items: [changeSet(s, r.id)] };
    },
    getRunChangeContent: (req, reply) => {
      run(req.params.id!);
      const body = changeBodies(s).get(req.params.sha256!);
      if (body === undefined) throw notFound('Change content', req.params.sha256!);
      return sendBytes(req, reply, Buffer.from(body), 'text/plain; charset=utf-8');
    },

    // Artifacts
    listRunArtifacts: (req) =>
      page(
        s.artifacts.filter(
          (a) =>
            a.runId === req.params.id &&
            (!req.query.phase || a.phaseId === req.query.phase) &&
            (!req.query.type || a.type === req.query.type) &&
            (!req.query.status || a.status === req.query.status),
        ),
        req.query,
      ),
    // The body is the file itself; kept in memory like the seeded artifacts.
    uploadArtifact: (req, reply) => {
      const body = req.body as Buffer | undefined;
      const rawName = req.headers['x-krama-filename'];
      if (typeof rawName !== 'string' || !rawName.trim())
        throw new ProblemError('validation_failed', 'The file name is missing', undefined, [
          { field: 'x-krama-filename', message: 'Send the file name, percent-encoded' },
        ]);
      if (!Buffer.isBuffer(body) || body.length === 0)
        throw new ProblemError('validation_failed', 'The file is empty', undefined, [
          { field: 'body', message: 'The file is empty' },
        ]);
      const mediaType = String(req.headers['content-type'] ?? 'application/octet-stream');
      const a: Artifact = {
        id: `art_${Date.now().toString(36)}${s.artifacts.length}` as Artifact['id'],
        name: decodeURIComponent(rawName).split(/[\\/]/).pop() || 'file',
        type: req.query.type ?? 'input',
        mediaType,
        size: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
        version: 1,
        status: 'draft',
        producer: { type: 'user', id: 'u_priya', name: 'Priya' },
        renditions: [],
        createdAt: new Date().toISOString(),
        links: {},
      };
      s.artifacts.push(a);
      s.artifactContent.set(a.id, { body, mediaType });
      reply.code(201);
      return a;
    },
    getArtifact: (req) => find(s.artifacts, req.params.id!, 'Artifact'),
    getArtifactContent: (req, reply) => {
      const a = find(s.artifacts, req.params.id!, 'Artifact');
      const c = s.artifactContent.get(a.id);
      if (!c) throw notFound('Artifact content', a.id);
      reply.header('etag', `"${a.sha256}"`);
      return sendBytes(req, reply, c.body, c.mediaType);
    },
    listArtifactVersions: (req) => ({ items: [find(s.artifacts, req.params.id!, 'Artifact')] }),

    // Decisions
    listDecisions: (req) =>
      filtered(
        s.decisions,
        req.query,
        (d: Decision, q) =>
          (!q.status || csv(q.status).includes(d.status)) &&
          (!q.kind || csv(q.kind).includes(d.kind)) &&
          (!q.runId || d.runId === q.runId) &&
          (!q.assignee ||
            Boolean(d.assignees?.users?.includes(q.assignee)) ||
            Boolean(d.assignees?.roles?.includes(q.assignee))) &&
          (q.deferred === undefined ||
            (d.status === 'pending' &&
              d.deferredUntil !== undefined &&
              d.deferredUntil > new Date().toISOString()) ===
              (q.deferred === 'true')) &&
          textMatch(q.q, d.title, d.question),
      ),
    getDecision: (req) => find(s.decisions, req.params.id!, 'Decision'),
    resolveDecision: (req) =>
      resolveDecision(s, bus, find(s.decisions, req.params.id!, 'Decision'), req.body),
    deferDecision: (req) => {
      const d = deferDecision(bus, find(s.decisions, req.params.id!, 'Decision'), req.body.until);
      emitAudit('decision.deferred', { type: 'decision', id: d.id });
      return d;
    },
    reassignDecision: (req) => {
      const d = reassignDecision(bus, find(s.decisions, req.params.id!, 'Decision'), req.body);
      emitAudit('decision.reassigned', { type: 'decision', id: d.id });
      return d;
    },
    listRunDecisions: (req) =>
      page(
        s.decisions.filter(
          (d) => d.runId === req.params.id && (!req.query.status || d.status === req.query.status),
        ),
        req.query,
      ),

    // Packs
    listPacks: (req) =>
      filtered(
        s.packs,
        req.query,
        (p: Pack, q) =>
          (!q.status || csv(q.status).includes(p.status)) && textMatch(q.q, p.name, p.description),
      ),
    getPack: (req) => find(s.packs, req.params.id!, 'Pack'),
    getPackManifest: (req) => find(s.packs, req.params.id!, 'Pack'),
    getPackSandbox: (req) => packSandboxOf(req.params.id!),
    setPackSandbox: (req) => {
      find(s.packs, req.params.id!, 'Pack');
      packSandboxes.set(req.params.id!, (req.body as { setting: PackSandboxSetting }).setting);
      return packSandboxOf(req.params.id!);
    },
    listPackRuns: (req) =>
      page(
        s.runs.filter((r) => r.pack.id === req.params.id),
        req.query,
      ),
    getPackInputsSchema: (req) => find(s.packs, req.params.id!, 'Pack').inputsSchema,

    // Backends
    listBackends: (req) => page(s.backends, req.query),
    getBackend: (req) => find(s.backends, req.params.id!, 'Backend'),

    // Agent definitions / projects
    listAgentDefinitions: (req) =>
      filtered(
        s.definitions,
        req.query,
        (d, q) =>
          (!q.role || d.role === q.role) &&
          (!q.backend || d.backend.wrapper === q.backend) &&
          (!q.capability || d.capabilities.includes(q.capability)),
      ),
    getAgentDefinition: (req) =>
      find(s.definitions, decodeURIComponent(req.params.id!), 'Agent definition'),
    listProjects: (req) => page(s.projects, req.query),
    createProject: (req, reply) => {
      const b = req.body;
      const p = {
        id: `proj_${Date.now().toString(36)}` as `proj_${string}`,
        name: b.name,
        ...(b.description ? { description: b.description } : {}),
        ...(b.defaultPackId ? { defaultPackId: b.defaultPackId } : {}),
        memoryScope: { type: 'project' as const, id: `proj_${b.name}` },
        ...(b.budget
          ? { budget: { max: { amount: b.budget.max, currency: 'USD' as const }, spent: null } }
          : {}),
        createdAt: new Date().toISOString(),
        links: {},
      };
      s.projects.push(p);
      reply.code(201);
      return p;
    },
    getProject: (req) => find(s.projects, req.params.id!, 'Project'),
    patchProject: (req) => Object.assign(find(s.projects, req.params.id!, 'Project'), req.body),

    // Fleet
    listAgents: (req) =>
      filtered(
        s.agents,
        req.query,
        (a: Agent, q) =>
          (!q.status || csv(q.status).includes(a.status)) &&
          (!q.role || a.role === q.role) &&
          (!q.runId || a.assignment?.runId === q.runId),
      ),
    spawnAgent: (req, reply) => {
      const def = find(s.definitions, req.body.definitionId, 'Agent definition');
      const id = `agt_${Date.now().toString(36)}`;
      const a: Agent = {
        id: id as Agent['id'],
        definitionId: def.id,
        role: def.role,
        backend: def.backend.wrapper,
        ...(def.backend.model ? { model: def.backend.model } : {}),
        status: 'starting',
        url: 'http://127.0.0.1:41999',
        startedAt: new Date().toISOString(),
        links: {},
      };
      s.agents.push(a);
      bus.emit('agent.spawned', { type: 'agent', id }, { agentId: id, status: 'starting' });
      const idle = () => {
        a.status = 'idle';
        bus.emit('agent.idle', { type: 'agent', id }, { agentId: id, status: 'idle' });
      };
      if (autoProgress) setTimeout(idle, 800).unref();
      else idle();
      reply.code(201);
      return a;
    },
    getAgent: (req) => find(s.agents, req.params.id!, 'Agent'),
    stopAgent: (req, reply) => {
      const a = find(s.agents, req.params.id!, 'Agent');
      s.agents.splice(s.agents.indexOf(a), 1);
      bus.emit('agent.stopped', { type: 'agent', id: a.id }, { agentId: a.id, status: 'stopped' });
      reply.code(204);
      return undefined;
    },
    restartAgent: (req) => {
      const a = find(s.agents, req.params.id!, 'Agent');
      a.status = 'idle';
      bus.emit('agent.restarted', { type: 'agent', id: a.id }, { agentId: a.id, status: 'idle' });
      return a;
    },
    getAgentHealth: (req) => ({
      status: find(s.agents, req.params.id!, 'Agent').status === 'unhealthy' ? 'degraded' : 'ok',
    }),
    getAgentCard: (req) => {
      const a = find(s.agents, req.params.id!, 'Agent');
      return { name: a.role, url: a.url, protocolVersion: '1.0', skills: [] };
    },
    sendAgentMessage: (req, reply) => {
      const a = find(s.agents, req.params.id!, 'Agent');
      const messageId = `msg_${Date.now().toString(36)}`;
      const steps: [string, string][] = [
        ['activity.status', 'Thinking'],
        ['activity.tool_call', 'fs.list .'],
        ['activity.tool_result', '5 entries'],
        ['activity.message', `Echo: ${req.body.text}`],
      ];
      steps.forEach(([type, text], i) => {
        const emit = () =>
          bus.emit(type, { type: 'agent', id: a.id }, { messageId, text, agent: a.role });
        if (autoProgress) setTimeout(emit, 300 * (i + 1)).unref();
        else emit();
      });
      reply.code(202);
      return { messageId };
    },
    matchAgents: (req) => {
      const want = req.body.capabilities as string[];
      const candidates = s.definitions
        .map((d) => {
          const hit = want.filter((c) => d.capabilities.includes(c));
          const backendBonus = req.body.backend && d.backend.wrapper === req.body.backend ? 1 : 0;
          return {
            definition: d,
            score: hit.length / Math.max(want.length, 1) + backendBonus,
            reasons: [...hit.map((c) => `capability:${c}`), ...(backendBonus ? ['backend'] : [])],
          };
        })
        .filter((c) => c.score > 0)
        .sort((a, b) => b.score - a.score);
      return { candidates };
    },
    getFleetCapacity: () => ({
      used: s.agents.length,
      max: s.capabilities.limits.agentCapacity.max,
      backends: s.capabilities.backends.map((b) => ({
        wrapper: b.wrapper,
        used: s.agents.filter((a) => a.backend === b.wrapper).length,
        healthy: b.wrapper !== 'a2a-antigravity',
        costToday: b.wrapper === 'a2a-copilot' ? 0 : b.wrapper === 'a2a-antigravity' ? null : 38.1,
      })),
    }),

    // Memory
    listMemoryRecords: (req) =>
      filtered(
        s.memory,
        req.query,
        (m, q) =>
          (!q.scope || m.scope.type === q.scope) &&
          (!q.scopeId || m.scope.id === q.scopeId) &&
          (!q.status || csv(q.status).includes(m.status)) &&
          (!q.trust || m.trust === q.trust) &&
          textMatch(q.q, m.content),
      ),
    getMemoryRecord: (req) => find(s.memory, req.params.id!, 'Memory record'),
    listMemoryScopes: () => ({ items: s.memoryScopes }),
    listMemoryProposals: (req) =>
      page(
        s.decisions.filter((d) => d.kind === 'memory'),
        req.query,
      ),

    // Schedules
    listSchedules: (req) => page(s.schedules, req.query),
    getSchedule: (req, reply) => versioned(reply, find(s.schedules, req.params.id!, 'Schedule')),
    // The same rule as the server: a change needs the current `If-Match`, and one made on an older copy is refused.
    patchSchedule: (req, reply) => {
      const x = find(s.schedules, req.params.id!, 'Schedule');
      const header = String(req.headers['if-match'] ?? '').trim();
      if (!header)
        throw new ProblemError(
          'precondition_required',
          'This change needs an If-Match header with the current ETag',
        );
      if (header.replace(/^W\//, '') !== `"v${x.version ?? 1}"`)
        throw new ProblemError(
          'precondition_failed',
          'The If-Match value does not match the current version',
          'The schedule changed since you read it. Load it again and redo the change.',
        );
      const b = (req.body ?? {}) as Partial<Schedule>;
      if (b.name !== undefined && !String(b.name).trim())
        throw new ProblemError('validation_failed', 'A schedule needs a name', 'Give it a name.');
      const trigger =
        b.trigger?.type === 'webhook'
          ? { ...b.trigger, url: `/api/v1/triggers/webhooks/${x.id}` }
          : b.trigger;
      Object.assign(x, b, trigger ? { trigger } : {});
      if (trigger) {
        const next = fireTimes(trigger, 1)[0];
        if (next) x.nextFireAt = next;
        else delete x.nextFireAt;
      }
      x.version = (x.version ?? 1) + 1;
      return versioned(reply, x);
    },
    deleteSchedule: (req, reply) => {
      s.schedules.splice(s.schedules.indexOf(find(s.schedules, req.params.id!, 'Schedule')), 1);
      reply.code(204);
      return undefined;
    },
    pauseSchedule: (req) => {
      const x = find(s.schedules, req.params.id!, 'Schedule');
      x.status = 'paused';
      x.version = (x.version ?? 1) + 1;
      bus.emit('schedule.paused', { type: 'schedule', id: x.id }, { scheduleId: x.id });
      return x;
    },
    resumeSchedule: (req) => {
      const x = find(s.schedules, req.params.id!, 'Schedule');
      x.status = 'active';
      x.version = (x.version ?? 1) + 1;
      return x;
    },
    createSchedule: (req, reply) => {
      const b = req.body ?? {};
      const pack = find(s.packs, b.pack?.id, 'Pack');
      if (typeof b.name !== 'string' || !b.name.trim())
        throw new ProblemError('validation_failed', 'A schedule needs a name', 'Give it a name.');
      if (!b.trigger?.type)
        throw new ProblemError(
          'validation_failed',
          'A schedule needs a trigger',
          'Say when it runs.',
        );
      const id = `sch_${Date.now().toString(36)}` as Schedule['id'];
      // The address of a webhook is the server's to give, from the schedule's id.
      const trigger =
        b.trigger.type === 'webhook'
          ? { ...b.trigger, url: `/api/v1/triggers/webhooks/${id}` }
          : b.trigger;
      const next = fireTimes(trigger, 1)[0];
      const x: Schedule = {
        id,
        name: b.name.trim(),
        ...(b.description ? { description: b.description } : {}),
        pack: { id: pack.id, pin: b.pack.pin ?? 'latest' },
        ...(b.projectId ? { projectId: b.projectId } : {}),
        trigger,
        input: b.input ?? {},
        ...(b.target ? { target: b.target } : {}),
        ...(b.offline ? { offline: b.offline } : {}),
        policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1, ...b.policies },
        budget: b.budget ?? { perRun: { amount: 5, currency: 'USD' } },
        status: 'active',
        version: 1,
        ...(next ? { nextFireAt: next } : {}),
        owner: { type: 'user', id: 'u_priya', name: 'Priya' },
        createdAt: new Date().toISOString(),
        links: {},
      };
      s.schedules.unshift(x);
      reply.code(201);
      return x;
    },
    fireSchedule: (req, reply) => {
      const x = find(s.schedules, req.params.id!, 'Schedule');
      if (x.status === 'proposed')
        throw new ProblemError(
          'conflict',
          'This schedule is not confirmed yet',
          'Confirm it in the Inbox first.',
        );
      // A fired schedule starts a run the way a person does, then says it came from the schedule.
      const text = typeof x.input.text === 'string' ? x.input.text : undefined;
      const r = api.createRun!(
        {
          params: {},
          query: {},
          headers: {},
          body: {
            packId: x.pack.id,
            title: x.name,
            input: text ? { text } : {},
            ...(x.projectId ? { projectId: x.projectId } : {}),
            budget: { max: x.budget.perRun.amount },
          },
        },
        reply,
      ) as Run;
      r.trigger = { type: 'schedule', scheduleId: x.id };
      r.createdBy = { type: 'schedule', id: x.id, name: x.name };
      x.lastRun = { runId: r.id, status: r.status, at: r.createdAt };
      reply.code(201);
      return r;
    },
    listScheduleRuns: (req) => {
      const x = find(s.schedules, req.params.id!, 'Schedule');
      return page(
        s.runs.filter(
          (r) =>
            (r.trigger.type === 'schedule' && r.trigger.scheduleId === x.id) ||
            r.id === x.lastRun?.runId,
        ),
        req.query,
      );
    },
    previewSchedule: (req) => {
      const count = Math.min(Math.max(Number(req.body?.count ?? 5) || 5, 1), 50);
      const t = req.body?.trigger;
      if (!t?.type || t.type === 'webhook' || t.type === 'event')
        throw new ProblemError(
          'validation_failed',
          'Only a timed trigger has fire times',
          'Preview a cron, interval or once trigger.',
        );
      if (
        t.type === 'cron' &&
        String(t.expression ?? '')
          .trim()
          .split(/\s+/).length !== 5
      )
        throw new ProblemError(
          'validation_failed',
          'The cron expression needs five fields',
          'Minute, hour, day of month, month and day of week.',
          [{ field: 'trigger.expression', message: 'The cron expression needs five fields' }],
        );
      return { fireTimes: fireTimes(t, count) };
    },

    // Secrets: names and who set them, never a value
    listOrgSecrets: (req) => page(s.secrets, req.query),
    createOrgSecret: (req, reply) => {
      const b = req.body;
      if (s.secrets.some((x) => x.name === b.name))
        throw new ProblemError(
          'conflict',
          'A secret with that name exists',
          'Replace its value instead, or choose another name.',
        );
      const now = new Date().toISOString();
      const x: OrgSecretView = {
        name: b.name,
        kind: b.kind,
        description: b.description ?? '',
        ...(b.provider ? { provider: b.provider } : {}),
        ...(b.env ? { env: b.env } : {}),
        location: s.secretSettings.backend,
        createdBy: 'u_priya',
        createdAt: now,
        updatedBy: 'u_priya',
        updatedAt: now,
      };
      s.secrets.push(x);
      emitAudit('secret.created', { type: 'secret', id: x.name });
      reply.code(201);
      return x;
    },
    getOrgSecret: (req) => secret(req.params.name!),
    updateOrgSecret: (req) => {
      const x = secret(req.params.name!);
      const b = req.body;
      if (b.description !== undefined) x.description = b.description;
      if (b.kind !== undefined) x.kind = b.kind;
      // A new value goes where new values go now.
      if (b.value !== undefined) x.location = s.secretSettings.backend;
      x.updatedBy = 'u_priya';
      x.updatedAt = new Date().toISOString();
      emitAudit('secret.updated', { type: 'secret', id: x.name });
      return x;
    },
    deleteOrgSecret: (req, reply) => {
      const x = secret(req.params.name!);
      s.secrets.splice(s.secrets.indexOf(x), 1);
      emitAudit('secret.deleted', { type: 'secret', id: x.name });
      reply.code(204);
      return undefined;
    },
    testOrgSecret: (req) => {
      const x = secret(req.params.name!);
      return { present: true, location: x.location };
    },
    getOrgSecretSettings: () => s.secretSettings,
    updateOrgSecretSettings: (req) => {
      const b = req.body;
      const held = s.secretSettings.vault;
      if (b.backend === 'vault' && !b.vault?.address && !held?.address)
        throw new ProblemError(
          'validation_failed',
          'Vault needs an address',
          'Give the address of your Vault server.',
          [{ field: 'vault.address', message: 'Give the address of your Vault server' }],
        );
      const vault = b.vault
        ? {
            address: b.vault.address || held?.address || '',
            mount: b.vault.mount ?? held?.mount ?? 'secret',
            pathPrefix: b.vault.pathPrefix ?? held?.pathPrefix ?? 'krama/org_local',
            ...((b.vault.namespace ?? held?.namespace)
              ? { namespace: b.vault.namespace ?? held?.namespace }
              : {}),
            tokenSet: !!b.token || !!held?.tokenSet,
          }
        : held;
      s.secretSettings = {
        backend: b.backend,
        ...(vault ? { vault } : {}),
        updatedAt: new Date().toISOString(),
        updatedBy: 'u_priya',
      };
      emitAudit('secret_settings.changed', { type: 'organization', id: ORG_LOCAL });
      return s.secretSettings;
    },

    // Governance
    listPermissions: (req) =>
      page(
        s.packs
          .filter((p) => p.status === 'installed')
          .flatMap((p) =>
            p.permissions.map((pr) => ({
              id: `${p.id}:${pr.id}`,
              holder: { type: 'pack' as const, id: p.id },
              request: { kind: pr.kind, subject: pr.subject, risk: pr.risk },
              grantedAt: p.installedAt ?? new Date().toISOString(),
            })),
          ),
        req.query,
      ),
    revokePermission: (req, reply) => {
      emitAudit('permission.revoked', { type: 'permission', id: req.params.id! });
      reply.code(204);
      return undefined;
    },
    listBudgets: () => ({
      items: s.projects
        .filter((p) => p.budget)
        .map((p) => ({
          scopeType: 'project' as const,
          scopeId: p.id,
          max: p.budget!.max,
          spent: p.budget!.spent,
          period: 'month' as const,
        })),
    }),
    putBudget: (req) => {
      const p = find(s.projects, req.params.id!, 'Project');
      p.budget = { max: req.body.max, spent: p.budget?.spent ?? null };
      return {
        scopeType: 'project',
        scopeId: p.id,
        max: p.budget.max,
        spent: p.budget.spent,
        period: req.body.period,
      };
    },
    getUsage: (req) => {
      const groupBy = req.query.groupBy ?? 'backend';
      const rows = s.capabilities.backends.map((b) => {
        const rs = s.runs.filter((r) => r.orchestrator.backend === b.wrapper);
        const reported = rs.filter((r) => r.budget.spent !== null);
        return {
          key: b.wrapper,
          label: b.label,
          cost: reported.length
            ? {
                amount:
                  Math.round(reported.reduce((a, r) => a + r.budget.spent!.amount, 0) * 100) / 100,
                currency: 'USD' as const,
              }
            : null,
          usage: [{ unit: 'calls', quantity: rs.length }],
        };
      });
      return { groupBy, rows };
    },
    getOrgUsage: (req) => orgUsage(s, req.params.orgId!),
    // The mock makes no sandboxes: a local install runs agents on this machine.
    getOrgSandboxes: (req) => noSandboxes(req.params.orgId!),
    setOrgSandboxes: (req) => noSandboxes(req.params.orgId!),
    setOrgQuotas: (req) => {
      s.quotas = req.body.limits;
      return orgUsage(s, req.params.orgId!);
    },
    getSystemHealth: () => ({ machines: machinesHealth(s) }),
    getBackendModels: (req) => backendModels(s, req.params.id!),
    refreshBackendModels: (req) => backendModels(s, req.params.id!),
    checkSystemHealth: (req) => {
      const body = req.body as CheckMachine;
      const m = machinesHealth(s).find((x) => x.id === body.machineId);
      if (!m) throw new ProblemError('not_found', `No machine ${body.machineId}`);
      if (!m.online)
        throw new ProblemError(
          'conflict',
          'Offline',
          'This machine is offline. Start Krama on it, then check again.',
        );
      checkServerHealth(s, m.kind === 'server' ? body : { machineId: body.machineId });
      return machinesHealth(s).find((x) => x.id === body.machineId)!;
    },
    listRunners: (req) =>
      page(
        s.runners
          .filter((r) => !req.query.status || r.status === req.query.status)
          .map((r) => runnerWithUpdate(s, r)),
        req.query,
      ),
    getRunner: (req) => runnerWithUpdate(s, find(s.runners, req.params.id!, 'Runner')),
    updateRunner: (req) => {
      const r = find(s.runners, req.params.id!, 'Runner');
      if (r.status === 'revoked')
        throw new ProblemError('conflict', 'Revoked', 'A revoked machine cannot be renamed.');
      r.name = String((req.body as { name: string }).name).trim();
      return runnerWithUpdate(s, r);
    },
    revokeRunner: (req) => {
      const r = find(s.runners, req.params.id!, 'Runner');
      if (r.status !== 'revoked') {
        r.status = 'revoked';
        r.connected = false;
        r.revokedAt = new Date().toISOString();
        r.revokedBy = 'u_priya';
      }
      return r;
    },
    listMembers: (req) => page(s.members, req.query),
    updateMember: (req) => {
      const m = s.members.find((x) => x.userId === req.params.userId);
      if (!m) throw notFound('Person', req.params.userId!);
      const { role } = req.body as { role: OrgMember['role'] };
      if (
        m.role === 'admin' &&
        role !== 'admin' &&
        !s.members.some((x) => x !== m && x.role === 'admin')
      )
        throw new ProblemError(
          'conflict',
          'This is the last administrator. Make someone else an administrator first',
        );
      m.role = role;
      m.roles = [role];
      return m;
    },
    getRunnerSettings: () => s.runnerSettings,
    updateRunnerSettings: (req) => {
      const patch = validateSettingsPatch(s.runnerSettings, req.body as never);
      s.runnerSettings = {
        ...s.runnerSettings,
        ...patch.set,
        updatedAt: new Date().toISOString(),
        updatedBy: 'u_priya',
      };
      for (const k of patch.remove) delete (s.runnerSettings as Record<string, unknown>)[k];
      return s.runnerSettings;
    },
    getRunnerRollout: () => rolloutView(s),
    updateRunnerRollout: (req) => {
      s.rollout = {
        ...rulesOf(s.rollout, req.body as never),
        updatedAt: new Date().toISOString(),
        updatedBy: 'u_priya',
      };
      return rolloutView(s);
    },
    listEnrolmentTokens: (req) => page(s.enrolments, req.query),
    revokeEnrolmentToken: (req) => {
      const t = find(s.enrolments, req.params.id!, 'Enrolment token');
      if (t.state === 'used')
        throw new ProblemError(
          'conflict',
          'Already used',
          'Revoke the machine it attached instead.',
        );
      if (t.state !== 'revoked')
        Object.assign(t, {
          state: 'revoked',
          revokedAt: new Date().toISOString(),
          revokedBy: 'u_priya',
        });
      return t;
    },
    createEnrolmentToken: (req, reply) => {
      if (!s.runnerSettings.enrolmentEnabled)
        throw new ProblemError(
          'conflict',
          'Enrolment is turned off',
          'Turn on enrolment tokens in the runner settings first.',
        );
      const now = Date.now();
      const id = `ret_${randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase()}`;
      const rec = {
        id,
        ...(req.body?.label ? { label: req.body.label as string } : {}),
        createdBy: 'u_priya',
        createdByName: 'Priya',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
        state: 'unused' as const,
      };
      s.enrolments.unshift(rec);
      reply.code(201);
      return {
        id,
        token: `kre_${randomUUID().replace(/-/g, '')}`,
        ...(rec.label ? { label: rec.label } : {}),
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
      };
    },
    listAudit: (req) => page(s.audit, req.query),
    listAllowedBackends: () => ({
      items: s.capabilities.backends.map((b) => ({
        wrapper: b.wrapper,
        allowed: b.wrapper !== 'a2a-copilot',
      })),
    }),
    ...mockCatalog(s, pendingOp, emitAudit),
    ...mockTools(),
  };
  return api;
}

/** A run's title from its request, cut at a word like the server does. */
function titleFromText(text: string | undefined, max = 80): string | undefined {
  const line = text
    ?.split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line || line.length <= max) return line;
  const head = line.slice(0, max);
  const at = head.lastIndexOf(' ');
  return `${(at > max / 2 ? head.slice(0, at) : head.slice(0, max - 1)).trimEnd()}…`;
}

/**
 * The next fire times of a timed trigger, for the preview and a new schedule's first run. The mock does not read cron:
 * an interval adds its seconds; a cron fires once a day at the time it names (or at this minute when it names none);
 * a once trigger fires once.
 */
function fireTimes(t: { type: string; [k: string]: unknown }, count: number): string[] {
  const now = Date.now();
  if (t.type === 'interval') {
    const step = Number(t.everySeconds) * 1000;
    if (!(step > 0)) return [];
    return Array.from({ length: count }, (_, i) => new Date(now + step * (i + 1)).toISOString());
  }
  if (t.type === 'once') {
    const at = Date.parse(String(t.at));
    return Number.isNaN(at) || at <= now ? [] : [new Date(at).toISOString()];
  }
  if (t.type === 'cron') {
    const [mi, ho] = String(t.expression ?? '')
      .trim()
      .split(/\s+/);
    const first = new Date(now);
    first.setSeconds(0, 0);
    if (/^\d+$/.test(mi ?? '')) first.setMinutes(Number(mi));
    if (/^\d+$/.test(ho ?? '')) first.setHours(Number(ho));
    while (first.getTime() <= now) first.setDate(first.getDate() + 1);
    return Array.from({ length: count }, (_, i) =>
      new Date(first.getTime() + i * 86_400_000).toISOString(),
    );
  }
  return [];
}
