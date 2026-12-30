import { createHash } from 'node:crypto';
import type { AgentDefinition, Pack, Run } from '@kramahq/contract';
import {
  aggregateUsage,
  budgetStatus,
  matchDefinitions,
  resolveRoster,
  DomainError,
  WorkspaceError,
  type EffectKind,
  type Engine,
  type Ports,
  type ResolvedRole,
  type RosterResolution,
} from '@kramahq/engine';
import { z } from 'zod';
import { ScopeError, type ToolErrorBody } from './errors.js';
import { graphRoles, type GraphRole } from './graph.js';
import { registerGuideTools } from './guide.js';
import {
  ATTACHMENT_TOOLS,
  type AttachmentSettings,
  type DownloadUrl,
  type WorkerAccess,
} from './attachments.js';
import { WAKING_TOOLS } from './waking.js';
import { ensureWorker } from './workers.js';
import type { Scope } from './tokens.js';

/** What the server wiring supplies about agents beyond the engine's ports. */
export interface AgentDirectory {
  definitions(): AgentDefinition[];
  /** Persona text for a definition (contents of `prompt.md`). */
  systemPrompt(definitionId: string): string;
  backendUsable(backend: string): boolean;
  /** Original wrapper config of a Git-installed definition, with paths resolved at its pinned commit. */
  definitionConfig?(
    definition: AgentDefinition,
  ): { json: Record<string, unknown>; root?: string } | undefined;
  /** MCP servers and environment to inject for a spawned agent (e.g. the pack's tools). */
  extras?(
    def: AgentDefinition,
    runId: string,
  ): { mcp?: Record<string, unknown>; env?: Record<string, string> };
  /**
   * The wrapper config of one agent of an installed pack, as it was loaded: an agent taken from git, or one whose config
   * points at files next to the pack. Its file paths are absolute, and `root` is the folder of the source they belong to.
   * Absent for a pack that is not installed from a directory.
   */
  agentFiles?(
    pack: Pack,
    agentId: string,
  ): { config: Record<string, unknown>; root?: string } | undefined;
}

export interface SharedState {
  /** In-flight delegations by idempotency key, so an orchestrator retry joins the running call instead of starting a second. */
  inflight: Map<string, Promise<unknown>>;
  /** Agent instance reused per run and role (keeps its session and workspace). */
  agents: Map<string, string>;
  /** Last conversation per run and role, for resuming. */
  contexts: Map<string, string>;
  /** Address each graph instance last had, so a restart that moves it is noticed and its callers are reconfigured. */
  urls: Map<string, string>;
}

export interface ToolCtx {
  scope: Scope;
  engine: Engine;
  ports: Ports;
  directory: AgentDirectory;
  state: SharedState;
  /** How the run's attached files reach agents. */
  attachments: AttachmentSettings;
  /** Makes a one-use download link on this server, when it has an address to give. */
  downloadUrl?: DownloadUrl | undefined;
  /** Gives a worker started for this run the Krama file tools (see `OrchestratorMcp.workerAccess`). */
  workerAccess?: WorkerAccess | undefined;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  run(ctx: ToolCtx, args: z.infer<z.ZodObject<S>>): Promise<unknown>;
}

const def = <S extends z.ZodRawShape>(t: ToolDef<S>): ToolDef<S> => t;

/**
 * Tools that only make sense when Krama relays delegations. In `native` mode the orchestrator reaches workers through
 * its own sub-agent tools, so these are not offered (offering both would let it bypass the configured roster).
 */
export const KRAMA_MODE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'delegate_to_agent',
  'query_agents',
]);

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const DEFAULT_READ_BYTES = 100_000;

const MEDIA_TYPES: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  csv: 'text/csv',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/**
 * A file of the run, byte for byte, read by the machine that holds it. `path` is relative to the workspace; agents often
 * report the absolute path they wrote to, so anything up to and including the workspace's own folder is dropped.
 */
async function readRunFile(c: ToolCtx, workspace: string, path: string): Promise<Uint8Array> {
  const browser = c.ports.workspaces;
  if (!browser)
    throw new ScopeError(
      'invalid_argument',
      'This server cannot read workspace files. Pass the content as text or base64 instead',
    );
  let rel = path.replace(/\\/g, '/');
  const root = `runs/${c.scope.runId}/${workspace === 'shared' ? 'shared' : `agents/${workspace}`}/`;
  const at = rel.indexOf(root);
  if (at >= 0) rel = rel.slice(at + root.length);
  rel = rel.replace(/^(\.\/)+/, '');
  const pieces: Uint8Array[] = [];
  let offset = 0;
  try {
    for (;;) {
      const r = await browser.read(c.scope.runId, workspace, rel, { offset });
      if (r.size > MAX_ARTIFACT_BYTES)
        throw new ScopeError(
          'invalid_argument',
          `Artifacts over ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB are not accepted here`,
        );
      pieces.push(r.bytes);
      offset += r.bytes.byteLength;
      if (r.eof || r.bytes.byteLength === 0) break;
    }
  } catch (e) {
    if (e instanceof WorkspaceError)
      throw new ScopeError('invalid_argument', `Could not read "${path}": ${e.message}`);
    throw e;
  }
  return new Uint8Array(Buffer.concat(pieces));
}

/**
 * Who wrote a workspace file, from what the agents reported while they worked: the newest report of a write to it, else
 * the newest shell command that redirects into it. Unknown stays unknown.
 */
async function writerOf(
  c: ToolCtx,
  path: string,
): Promise<{ type: 'agent'; id: string; name: string } | undefined> {
  const rel = path.replace(/\\/g, '/').replace(/^.*\/(shared|agents\/[^/]+)\//, '');
  const events = await c.ports.events.read({ topics: [`run:${c.scope.runId}`] });
  let found: { type: 'agent'; id: string; name: string } | undefined;
  for (const e of events) {
    if (e.type !== 'activity.status' && e.type !== 'activity.tool_call') continue;
    const data = e.data as { agent?: { id: string; role: string }; raw?: string } | undefined;
    if (!data?.agent || data.agent.role === 'orchestrator' || !data.raw) continue;
    let raw: { kind?: string; changes?: { path?: string }[]; command?: string };
    try {
      raw = JSON.parse(data.raw) as typeof raw;
    } catch {
      continue;
    }
    const wrote =
      (raw.kind === 'file_change' &&
        raw.changes?.some((x) => x.path === rel || x.path?.endsWith(`/${rel}`))) ||
      (typeof raw.command === 'string' &&
        [`> ${rel}`, `>${rel}`].some((s) => raw.command!.includes(s)));
    if (wrote) found = { type: 'agent', id: data.agent.id, name: data.agent.role };
  }
  return found;
}

const loadRun = async (c: ToolCtx): Promise<Run> => {
  const r = await c.ports.store.runs.get(c.scope.runId);
  if (!r) throw new DomainError('not_found', `Run ${c.scope.runId} not found`);
  return r.value.run;
};
const packOf = async (c: ToolCtx, run: Run): Promise<Pack> => {
  const p = await c.ports.packs.get(run.pack.id, run.pack.sha);
  if (!p) throw new DomainError('not_found', `Pack ${run.pack.id} not found`);
  return p;
};

const phaseView = (run: Run) =>
  (run.phases ?? []).map((p) => ({
    id: p.id,
    label: p.label,
    status: p.status,
    iteration: p.iteration,
    roles: p.agentRoles,
    dependsOn: p.dependsOn,
    ...(p.outcome
      ? {
          outcome: { status: p.outcome.status, gating: p.outcome.gating, reason: p.outcome.reason },
        }
      : {}),
  }));

const answeredDecisions = async (c: ToolCtx, runId: string) =>
  (await c.ports.store.decisions.list({ runId, status: ['resolved'] })).items
    .map((i) => i.value.decision)
    .filter((d) => d.resolution)
    .map((d) => ({
      title: d.title,
      ...(d.phaseId ? { phaseId: d.phaseId } : {}),
      chose:
        d.options.find((o) => o.id === d.resolution!.optionId)?.label ?? d.resolution!.optionId,
      ...(d.resolution!.input ? { note: d.resolution!.input } : {}),
    }));

/**
 * What a person said this run must do, when recording this phase would finish the run: the options they approved, and
 * for a follow-up what they asked. Empty when nobody said anything, or when other phases are still to come.
 */
async function toCheckBeforeFinishing(c: ToolCtx, run: Run, phaseId: string): Promise<string[]> {
  const phases = run.phases ?? [];
  const others = phases.filter((p) => p.id !== phaseId);
  if (!others.every((p) => p.status === 'completed' || p.status === 'skipped')) return [];
  const followUp = run.followUps?.find((f) => f.phaseId === phaseId);
  if (followUp) return [`They asked: ${followUp.text}`];
  return (await answeredDecisions(c, run.id))
    .filter((d) => d.title !== 'Final approval')
    .map((d) => `${d.title} They chose: ${d.chose}${d.note ? ` (${d.note})` : ''}`);
}

const FINAL_APPROVAL_ASKED =
  'Every phase is done and the platform has asked the person for the final approval; the run completes when they give it. Do not ask for it again. Give your closing report and end your turn.';

const runSummary = async (c: ToolCtx) => {
  const run = await loadRun(c);
  const answered = await answeredDecisions(c, run.id);
  const open = (await c.ports.store.decisions.list({ runId: run.id, status: ['pending'] })).items;
  const pending = open.map((i) => ({
    id: i.value.decision.id,
    kind: i.value.decision.kind,
    title: i.value.decision.title,
    phaseId: i.value.decision.phaseId,
  }));
  return {
    runId: run.id,
    title: run.title,
    status: run.status,
    ...(run.statusReason ? { statusReason: run.statusReason } : {}),
    mode: run.mode,
    currentPhaseIds: run.currentPhaseIds,
    phases: phaseView(run),
    pendingDecisions: pending,
    ...(open.some((i) => Object.values(i.value.effects).includes('finalize'))
      ? { next: FINAL_APPROVAL_ASKED }
      : {}),
    ...(answered.length ? { answeredDecisions: answered } : {}),
    ...(run.followUps?.length
      ? { followUps: run.followUps.map((f) => ({ phaseId: f.phaseId, asked: f.text })) }
      : {}),
  };
};

/** The roles the relay can call: the pack's roster, or for a graph pack the orchestrator's direct agents. */
const resolveForRun = async (
  c: ToolCtx,
  pack: Pack,
): Promise<{
  resolved: (ResolvedRole & Partial<GraphRole>)[];
  skipped: RosterResolution['skipped'];
}> => {
  const roles = graphRoles(c, pack);
  if (roles) return { resolved: roles, skipped: [] };
  return resolveRoster(pack.roster ?? [], c.directory.definitions(), {
    backendUsable: (b) => c.directory.backendUsable(b),
  });
};

const EFFECTS = [
  'advance',
  'loop_back',
  'halt',
  'answer',
  'proceed',
  'decline',
] as const satisfies readonly EffectKind[];

// ---- tools ------------------------------------------------------------------

export const TOOLS = [
  def({
    name: 'get_run',
    title: 'Get run state',
    description:
      'Current state of your run: status, phases with their status and iteration, pending decisions, and what a person chose on the answered ones. Call this first, and again after a restart, to see where things stand.',
    input: {},
    run: (c) => runSummary(c),
  }),

  def({
    name: 'query_agents',
    title: 'Query agents',
    description:
      "Which agents you can delegate to. Without arguments: the run's roster, the definition chosen for each role, other candidates, and running instances. With capabilities or role: a ranked search across all definitions.",
    input: {
      role: z.string().optional(),
      capabilities: z.array(z.string()).optional(),
      backend: z.string().optional(),
    },
    run: async (c, a) => {
      const run = await loadRun(c);
      const defs = c.directory.definitions();
      const usable = (d: AgentDefinition) => c.directory.backendUsable(d.backend.wrapper);
      if (a.capabilities?.length) {
        return {
          candidates: matchDefinitions(
            defs,
            {
              ...(a.role ? { role: a.role } : {}),
              capabilities: a.capabilities,
              ...(a.backend ? { backend: a.backend } : {}),
            },
            usable,
          ).map((m) => ({
            definitionId: m.definition.id,
            role: m.definition.role,
            backend: m.definition.backend.wrapper,
            coverage: m.coverage,
            reasons: m.reasons,
          })),
        };
      }
      const pack = await packOf(c, run);
      const instances = c.ports.agents?.list({}) ?? [];
      const graph = graphRoles(c, pack);
      if (graph)
        return {
          roles: graph
            .filter((r) => !a.role || r.role === a.role)
            .map((r) => ({
              role: r.role,
              description: r.definition.description,
              count: 1,
              optional: false,
              selected: { definitionId: r.definition.id, backend: r.backend },
              candidates: [],
              instances: instances
                .filter((i) => i.role === r.definition.role && i.status !== 'stopped')
                .map((i) => ({ id: i.id, status: i.status, backend: i.backend })),
            })),
        };
      const roles = (pack.roster ?? [])
        .filter((r) => !a.role || r.role === a.role)
        .map((entry) => {
          let selected: { definitionId: string; backend: string } | null = null;
          let reason: string | undefined;
          try {
            const r = resolveRoster([entry], defs, {
              backendUsable: (b) => c.directory.backendUsable(b),
            });
            const hit = r.resolved[0];
            if (hit) selected = { definitionId: hit.definition.id, backend: hit.backend };
            else reason = r.skipped[0]?.reason;
          } catch (e) {
            reason = e instanceof DomainError ? e.message : 'unresolved';
          }
          const candidates = matchDefinitions(
            defs,
            {
              role: entry.role,
              ...(entry.select.capabilities ? { capabilities: entry.select.capabilities } : {}),
              ...(entry.select.backend ? { backend: entry.select.backend } : {}),
            },
            usable,
          ).map((m) => ({
            definitionId: m.definition.id,
            backend: m.definition.backend.wrapper,
            coverage: m.coverage,
          }));
          return {
            role: entry.role,
            count: entry.count ?? 1,
            optional: entry.optional ?? false,
            selected,
            ...(reason ? { reason } : {}),
            candidates,
            instances: instances
              .filter((i) => i.role === entry.role && i.status !== 'stopped')
              .map((i) => ({ id: i.id, status: i.status, backend: i.backend })),
          };
        });
      return { roles };
    },
  }),

  def({
    name: 'delegate_to_agent',
    title: 'Delegate to an agent',
    description:
      "Give a task to the agent for a role and wait for the result. Starts the agent if needed and reuses its conversation for follow-ups. Returns the agent's answer, any question it needs answered, artifacts it produced and cost. The platform enforces run state, budget and allowed backends.",
    input: {
      phaseId: z.string().describe('The active phase this work belongs to'),
      role: z.string().describe('A role from query_agents'),
      task: z.string().min(1).describe('What the agent should do, with everything it needs'),
      contextId: z
        .string()
        .optional()
        .describe(
          'Resume a specific conversation; by default the last one with this role is resumed',
        ),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(6 * 60 * 60_000)
        .optional()
        .describe('Longer budget for long jobs'),
    },
    run: async (c, a) => {
      // Same phase, role and task while one is running: join it (an orchestrator retry must not double-delegate).
      const key = createHash('sha256')
        .update(`${c.scope.runId}\0${a.phaseId}\0${a.role}\0${a.task}`)
        .digest('hex');
      const running = c.state.inflight.get(key);
      if (running) return running;
      const p = (async () => {
        const run = await loadRun(c);
        const pack = await packOf(c, run);
        const resolved = (await resolveForRun(c, pack)).resolved.find((r) => r.role === a.role);
        if (!resolved)
          throw new DomainError(
            'not_found',
            `No agent for role "${a.role}". Call query_agents to see the roster.`,
            { role: a.role, roles: (pack.roster ?? []).map((r) => r.role) },
          );
        const runtime = c.ports.agents;
        if (!runtime) throw new DomainError('not_found', 'No agent runtime is configured');
        const slot = `${run.id}:${a.role}`;
        const ref = await ensureWorker(c, run, resolved, { runId: run.id, phaseId: a.phaseId });
        const agentId = ref.id;
        runtime.assign(agentId, { runId: run.id, phaseId: a.phaseId });
        const contextId = a.contextId ?? c.state.contexts.get(slot);
        try {
          const iteration = run.phases?.find((x) => x.id === a.phaseId)?.iteration ?? 0;
          const stepKey = createHash('sha256')
            .update(`${run.id}\0${a.phaseId}\0${iteration}\0${a.role}\0${a.task}`)
            .digest('hex')
            .slice(0, 32);
          const r = await c.engine.steps.delegate({
            runId: run.id,
            phaseId: a.phaseId,
            agent: ref,
            text: a.task,
            key: stepKey,
            ...(contextId ? { contextId } : {}),
            ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
          });
          if (r.step.a2a.contextId) c.state.contexts.set(slot, r.step.a2a.contextId);
          return {
            stepId: r.step.id,
            status: r.status,
            ...(r.cached
              ? {
                  cached: true,
                  note: 'This exact task was already completed; the earlier result is returned and no agent was contacted.',
                }
              : {}),
            answer: r.answer,
            ...(r.question ? { question: r.question } : {}),
            ...(r.error ? { error: r.error } : {}),
            artifacts: r.artifacts.map((x) => ({
              id: x.id,
              name: x.name,
              type: x.type,
              mediaType: x.mediaType,
              size: x.size,
            })),
            usage: r.usage,
            cost: r.step.cost ?? null,
            ...(r.step.a2a.contextId ? { contextId: r.step.a2a.contextId } : {}),
            agent: { id: ref.id, backend: ref.backend },
          };
        } finally {
          runtime.assign(agentId, undefined);
        }
      })().finally(() => c.state.inflight.delete(key));
      c.state.inflight.set(key, p);
      return p;
    },
  }),

  def({
    name: 'record_phase_outcome',
    title: 'Record phase outcome',
    description:
      'Record your verdict on an active phase. gating: continue (accept; a methodology gate may then ask a person), loop_back (send work back to loopTarget; the platform caps automated loops), skip_downstream, or halt. Returns the run state after the engine applied it.',
    input: {
      phaseId: z.string(),
      status: z.enum(['success', 'failure', 'partial', 'blocked', 'skipped']),
      reason: z.string().min(1),
      gating: z.enum(['continue', 'loop_back', 'skip_downstream', 'halt']),
      loopTarget: z.string().optional(),
      feedback: z.string().optional(),
      checked: z
        .string()
        .min(1)
        .optional()
        .describe(
          'One sentence: what you opened and compared with what the person approved or asked for. Required to finish a run they had a say in.',
        ),
      findings: z
        .array(
          z.object({
            severity: z.enum(['info', 'minor', 'major', 'blocker']),
            title: z.string(),
            detail: z.string().optional(),
            ref: z.string().optional(),
          }),
        )
        .optional(),
    },
    run: async (c, a) => {
      if (a.gating === 'continue' && a.status === 'success' && !a.checked) {
        const said = await toCheckBeforeFinishing(c, await loadRun(c), a.phaseId);
        if (said.length)
          throw new ScopeError(
            'invalid_argument',
            `This would finish the run, and a person had a say in it:\n${said
              .map((s) => `- ${s}`)
              .join(
                '\n',
              )}\nOpen what was produced and compare it with that. If it differs, send the work back to be fixed first. If it matches, record the outcome again with \`checked\` set to one sentence on what you compared.`,
          );
      }
      await c.engine.runs.recordPhaseOutcome(c.scope.runId, a.phaseId, {
        status: a.status,
        reason: a.checked ? `${a.reason}\n\nChecked: ${a.checked}` : a.reason,
        gating: a.gating,
        ...(a.loopTarget ? { loopTarget: a.loopTarget } : {}),
        ...(a.feedback ? { feedback: a.feedback } : {}),
        ...(a.findings ? { findings: a.findings } : {}),
      });
      return runSummary(c);
    },
  }),

  def({
    name: 'tell_person',
    title: 'Tell the person what is happening',
    description:
      'One short, plain sentence for the person watching this run: what is happening now and what comes next, for example "The writer is drafting the outline. I will ask you to approve it next." Call it just before you hand work to an agent and whenever the run is about to wait. No tool names, ids or file paths. It asks nothing: use request_decision for questions.',
    input: {
      message: z.string().trim().min(1).max(400),
    },
    run: async (c, a) => {
      const run = await loadRun(c);
      await c.engine.ingest.ingest(
        {
          runId: run.id,
          agent: {
            id: run.orchestrator.agentId ?? run.orchestrator.definitionId,
            role: 'orchestrator',
            backend: run.orchestrator.backend,
          },
          channel: 'a2a',
        },
        [{ kind: 'sideband', type: 'message', text: a.message }],
      );
      return { shown: true };
    },
  }),

  def({
    name: 'set_plan',
    title: 'Set the plan',
    description:
      'Declare the phases of this run (id, label, and the phase ids each depends on). Without a plan the run has one phase, `run`. Call it once near the start; call it again to revise phases that have not started. Phases that have started cannot be removed or re-wired. Phases whose dependencies are done start at once. Not available for a pack that declares its own phases.',
    input: {
      phases: z
        .array(
          z.object({
            id: z.string().describe('Lowercase letters, digits and hyphens, e.g. "research"'),
            label: z.string(),
            dependsOn: z.array(z.string()).optional(),
          }),
        )
        .min(1),
    },
    run: async (c, a) => {
      await c.engine.runs.setPlan(c.scope.runId, a.phases);
      return runSummary(c);
    },
  }),

  def({
    name: 'request_decision',
    title: 'Ask a person to decide',
    description:
      'Ask a person a question the run needs answered (missing information, a choice, a review). The run waits. Every option must say what the platform does when chosen (effect): advance, loop_back, halt, answer, proceed or decline. You cannot offer options the platform does not implement. Never ask for the final approval of the run: when it needs one, the platform asks for it once every phase is recorded. Ask everything you need before you record the last phase; one request per question, and the person can skip a question of kind input.',
    input: {
      kind: z.enum(['input', 'review', 'approval']),
      title: z.string().min(1),
      question: z.string().min(1).describe('Markdown'),
      phaseId: z.string().optional(),
      options: z
        .array(
          z.object({
            id: z.string().regex(/^[a-z][a-z0-9_]*$/),
            label: z.string(),
            style: z.enum(['primary', 'danger', 'neutral']).default('neutral'),
            effect: z.enum(EFFECTS),
            input: z
              .object({
                required: z.boolean(),
                label: z.string(),
                kind: z.enum(['text', 'markdown', 'choice']),
                choices: z.array(z.string()).optional(),
              })
              .optional(),
          }),
        )
        .min(1)
        .max(8),
      separate: z
        .boolean()
        .optional()
        .describe(
          'Only while the final approval is open: true when this approval is for something else, such as pushing a branch.',
        ),
      deadline: z.string().datetime().optional(),
      // Not `auto_approve`: an agent must not be able to ask for an approval that gives itself.
      onTimeout: z.enum(['expire', 'escalate', 'auto_reject']).optional(),
    },
    run: async (c, a) => {
      const run = await loadRun(c);
      if (a.phaseId && !run.phases?.some((p) => p.id === a.phaseId))
        throw new ScopeError('invalid_argument', `Unknown phase "${a.phaseId}"`);
      const artifacts = (await c.ports.artifacts.listByRun(run.id))
        .filter((x) => x.status !== 'superseded' && x.status !== 'rejected')
        .map((x) => x.id);
      const id = c.ports.ids.next('dec');
      const d = await c.engine.decisions.request(
        {
          decision: {
            id,
            kind: a.kind,
            ...(artifacts.length ? { context: { artifacts } } : {}),
            runId: run.id,
            ...(a.phaseId ? { phaseId: a.phaseId } : {}),
            title: a.title,
            question: a.question,
            options: a.options.map((o) => ({
              id: o.id,
              label: o.label,
              style: o.style,
              ...(o.input ? { input: o.input } : {}),
            })),
            ...(a.deadline ? { deadline: a.deadline } : {}),
            ...(a.onTimeout ? { onTimeout: a.onTimeout } : {}),
            createdAt: c.ports.clock.now().toISOString(),
            links: {},
          },
          effects: Object.fromEntries(a.options.map((o) => [o.id, o.effect])),
        },
        { fromOrchestrator: true, ...(a.separate ? { separate: true } : {}) },
      );
      if (d.id !== id)
        return {
          decisionId: d.id,
          status: d.status,
          message: `This was not asked. ${FINAL_APPROVAL_ASKED} If it asks for something the final approval does not cover, send it again with \`separate\`: true.`,
        };
      return {
        decisionId: d.id,
        status: d.status,
        message:
          'A person has been asked. The run is waiting; do not continue this phase until it is resolved.',
      };
    },
  }),

  def({
    name: 'store_artifact',
    title: 'Store an artifact',
    description:
      'Save a deliverable or working document for this run. For a file that exists in the workspace (anything an agent wrote) pass `path`: the file is copied exactly as it is. Never read a file and pass its content back as `text`; that stores your retyping of it, not the file. Use text or base64 only for content that is in no file. Pass supersedes to create a new version.',
    input: {
      name: z.string().min(1).optional().describe('Defaults to the file name when path is given'),
      path: z
        .string()
        .min(1)
        .optional()
        .describe('A file in the run workspace, for example deck/outline.md'),
      workspace: z.string().min(1).default('shared'),
      type: z.string().default('document'),
      mediaType: z.string().optional(),
      phaseId: z.string().optional(),
      summary: z.string().optional(),
      text: z.string().optional(),
      base64: z.string().optional(),
      supersedes: z.string().optional(),
    },
    run: async (c, a) => {
      if ([a.path, a.text, a.base64].filter((v) => v !== undefined).length !== 1)
        throw new ScopeError('invalid_argument', 'Provide exactly one of path, text or base64');
      const name = a.name ?? a.path?.split(/[\\/]/).filter(Boolean).pop();
      if (!name) throw new ScopeError('invalid_argument', 'Provide a name for the artifact');
      const mediaType =
        a.mediaType ??
        (a.path ? MEDIA_TYPES[a.path.split('.').pop()!.toLowerCase()] : undefined) ??
        (a.path ? 'application/octet-stream' : 'text/markdown');
      const bytes =
        a.path !== undefined
          ? await readRunFile(c, a.workspace, a.path)
          : a.text !== undefined
            ? new TextEncoder().encode(a.text)
            : Uint8Array.from(Buffer.from(a.base64!, 'base64'));
      if (bytes.byteLength > MAX_ARTIFACT_BYTES)
        throw new ScopeError(
          'invalid_argument',
          `Artifacts over ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB are not accepted here`,
        );
      let supersedes = a.supersedes;
      if (!supersedes && (await loadRun(c)).followUps?.length)
        // In a follow-up, a file of the same name is the next version of the one from before, whether or not the
        // orchestrator remembered its id. Otherwise the person sees two files and has to guess which is current.
        supersedes = (await c.ports.artifacts.listByRun(c.scope.runId))
          .filter((x) => x.name === name && x.status !== 'superseded' && x.status !== 'rejected')
          .at(-1)?.id;
      if (a.supersedes) {
        const prior = await c.ports.artifacts.get(a.supersedes);
        if (!prior || prior.runId !== c.scope.runId)
          throw new ScopeError('out_of_scope', 'You can only supersede artifacts of your own run');
      }
      const art = await c.ports.artifacts.put({
        runId: c.scope.runId,
        ...(a.phaseId ? { phaseId: a.phaseId } : {}),
        name,
        type: a.type,
        mediaType,
        producer: (a.path !== undefined ? await writerOf(c, a.path) : undefined) ?? {
          type: 'orchestrator',
          id: c.scope.runId,
        },
        bytes,
        ...(a.summary ? { summary: a.summary } : {}),
        ...(supersedes ? { supersedes } : {}),
      });
      await c.ports.events.append({
        type: 'artifact.created',
        subject: { type: 'artifact', id: art.id },
        runId: c.scope.runId as Run['id'],
        data: { artifactId: art.id, type: art.type, mediaType: art.mediaType, name: art.name },
      });
      return {
        id: art.id,
        name: art.name,
        version: art.version,
        size: art.size,
        sha256: art.sha256,
      };
    },
  }),

  def({
    name: 'get_artifact',
    title: 'Read an artifact',
    description:
      'Read an artifact of this run. Text is returned as text; other types as base64. Large artifacts are cut at maxBytes (default 100 KB); use offset to page.',
    input: {
      artifactId: z.string(),
      maxBytes: z.number().int().positive().max(2_000_000).optional(),
      offset: z.number().int().nonnegative().optional(),
    },
    run: async (c, a) => {
      const meta = await c.ports.artifacts.get(a.artifactId);
      // Same answer for "does not exist" and "belongs to another run": no probing across runs.
      if (!meta || meta.runId !== c.scope.runId)
        throw new DomainError('not_found', `Artifact ${a.artifactId} not found in this run`);
      const start = a.offset ?? 0;
      const limit = a.maxBytes ?? DEFAULT_READ_BYTES;
      const content =
        meta.size === 0
          ? { bytes: new Uint8Array(), size: 0 }
          : await c.ports.artifacts.read(a.artifactId, { start, end: start + limit - 1 });
      if (!content) throw new DomainError('not_found', `Content of ${a.artifactId} is missing`);
      const isText =
        /^text\//.test(meta.mediaType) || /json|xml|yaml|markdown/.test(meta.mediaType);
      return {
        id: meta.id,
        name: meta.name,
        type: meta.type,
        mediaType: meta.mediaType,
        version: meta.version,
        status: meta.status,
        size: meta.size,
        offset: start,
        truncated: start + content.bytes.byteLength < meta.size,
        ...(isText
          ? { text: new TextDecoder().decode(content.bytes) }
          : { base64: Buffer.from(content.bytes).toString('base64') }),
      };
    },
  }),

  def({
    name: 'get_budget',
    title: 'Get budget',
    description:
      'Spend against the run cap. `spent` is null when no backend reported cost: it is never estimated. Non-dollar usage (tokens, calls, credits) is listed by unit.',
    input: {},
    run: async (c) => {
      const run = await loadRun(c);
      const rec = (await c.ports.store.runs.get(run.id))!.value;
      const ledger = await c.ports.store.usage.forRun(run.id);
      const spent = run.budget.spent;
      return {
        max: run.budget.max,
        spent,
        percentUsed:
          spent && run.budget.max.amount > 0
            ? Math.round((spent.amount / run.budget.max.amount) * 100)
            : null,
        status: rec.capWaived
          ? 'waived'
          : budgetStatus(run.budget.max, spent, run.budget.warnAtPct),
        warnAtPct: run.budget.warnAtPct,
        onExceed: run.budget.onExceed,
        usage: aggregateUsage(ledger.map((l) => l.usage)),
        costReported: ledger.some((l) => l.cost !== null),
        byPhase: (run.phases ?? [])
          .filter((p) => p.cost !== undefined)
          .map((p) => ({ phaseId: p.id, cost: p.cost ?? null })),
      };
    },
  }),

  ...WAKING_TOOLS,
  ...ATTACHMENT_TOOLS,
] as const;

// The guide lists these tools from their own descriptions; handing them over here keeps the guide free of this module.
registerGuideTools(TOOLS, KRAMA_MODE_ONLY_TOOLS);

export type ToolName = (typeof TOOLS)[number]['name'];
export type { ToolErrorBody };
