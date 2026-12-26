import type { BackendRegistry } from '@kramahq/agent-runtime';
import { ORG_LOCAL } from '@kramahq/contract';
import type { AgentPlacement, OrgId, Pack, PlacementRequest, Run } from '@kramahq/contract';
import {
  DomainError,
  decidePlacement,
  mergeRequests,
  targetOf,
  type PlacementAgent,
  type PlacementInput,
  type PlacementPlanner,
  type PlacementRunner,
  type QuotaService,
  type RunnerRecord,
} from '@kramahq/engine';
import { placementSubjects, type OrgContext } from '@kramahq/orchestrator-mcp';
import {
  RunnerUnavailableError,
  defaultRunner,
  servesRun,
  takesNoWork,
  type RemoteAgentRuntimeOptions,
  type RunnerHub,
} from '@kramahq/runner-hub';
import { BUNDLE_FILES_FEATURE, RELAY_AGENT_FEATURE } from '@kramahq/runner-protocol';

/**
 * Whether more than one person uses this server for an organisation (ADR-0035, OD9). A server where people sign in (an
 * identity connection is set up, usable or not) or that holds another organisation than the built-in one is shared, and
 * its own runner then signs agents in with organisation credentials only. Otherwise it is one person's install, reached
 * with the access token alone, and the machine's login is that person's.
 */
export function sharedServerCheck(directory: {
  hasConnections(): Promise<boolean>;
}): (orgId: string) => Promise<boolean> {
  return async (orgId) => orgId !== ORG_LOCAL || (await directory.hasConnections());
}

export interface PlacementPlannerOptions {
  hub: RunnerHub;
  backends: BackendRegistry;
  orgContext: (orgId: OrgId) => OrgContext;
  /** The runner records of an organisation: who owns each, and whether it is shared. */
  records: (orgId: OrgId) => Promise<readonly RunnerRecord[]>;
  quotas: (orgId: OrgId) => Pick<QuotaService, 'sandboxRefusal'>;
  /** Hosted sandboxes exist on this server (a provisioner is configured). */
  hosted?: {
    /** Whether `auto` may choose hosted for an agent that has an organisation credential. Default no. */
    auto?: boolean;
    /**
     * Whether an agent in a sandbox can call agents on other runners. Default yes: a sandbox runs the runner this
     * server was built with, which asks for the relay. Set it to false for sandbox images that are older than that.
     */
    relay?: boolean;
  };
  /**
   * What the server itself asks for a pack, below the pack's own wishes: the deprecated `--hosted-packs` flag is
   * `{ default: 'hosted' }` for the packs it names.
   */
  serverRequest?: (pack: Pack) => PlacementRequest | undefined;
  /** Deprecated `preferClientRunner`: a connected machine of a person comes before every other place. */
  preferClient?: boolean;
  /**
   * Whether more than one person uses this server for the organisation (sign-in is set up, or it is not the built-in
   * organisation). Then the server's own runner never uses the machine's subscription login. Absent: one person.
   */
  sharedServer?: (orgId: OrgId) => Promise<boolean>;
  /** Asks machines again about what they last said they could not run, before a run is refused for it. */
  refresh?: (orgId: OrgId, backends: ReadonlySet<string>) => Promise<void>;
  /** The name of a saved credential an agent of this backend would use on the server's own runner, if there is one. */
  savedKey?: (orgId: OrgId, backendId: string) => Promise<string | undefined>;
  /** An organisation's own rules. */
  orgPolicy?: (orgId: OrgId) => { allowHosted?: boolean; allowedRunners?: string[] } | undefined;
}

export interface Decided {
  request: PlacementRequest;
  outcome: ReturnType<typeof decidePlacement>;
}

/**
 * The server's end of placement (ADR-0035): it gathers what the pure `decidePlacement` needs (the run's agents from the
 * pack and its delegation mode, the runners with their owners and what they report, the organisation's policy and
 * quotas) and returns its answer.
 */
export class ServerPlacementPlanner implements PlacementPlanner {
  constructor(private readonly o: PlacementPlannerOptions) {}

  async plan(i: Parameters<PlacementPlanner['plan']>[0]): Promise<Decided> {
    const { o } = this;
    const org = o.orgContext(i.orgId);
    const subjects = placementSubjects(
      { ports: org.ports, directory: org.directory },
      i.pack,
      i.orchestrator,
    );
    // An agent the pack does not have cannot be placed: say so rather than ignore it.
    const known = new Set([...Object.keys(i.pack.agents ?? {}), ...subjects.map((s) => s.id)]);
    const unknown = Object.keys(i.request?.agents ?? {}).filter((id) => !known.has(id));
    if (unknown.length)
      throw new DomainError(
        'invalid_option',
        `Placement names ${unknown.map((id) => `"${id}"`).join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not in this pack`,
        {
          errors: unknown.map((id) => ({
            field: `placement.agents.${id}`,
            message: 'not an agent of this pack',
          })),
        },
      );
    const layers = [i.request, i.pack.placement, o.serverRequest?.(i.pack)];
    const agents: PlacementAgent[] = subjects.map((s) => ({
      id: s.id,
      name: s.id,
      backend: { id: s.backend, auth: o.backends.get(s.backend)?.auth },
      mode: s.mode,
      ownCredential: s.ownCredential,
      files: s.files,
      target: targetOf(s.id, s.isOrchestrator, layers),
      calls: s.calls,
    }));
    await o.refresh?.(i.orgId, new Set(agents.map((a) => a.backend.id)));
    const input: PlacementInput = {
      runId: i.runId,
      agents,
      runners: await this.runners(i.orgId),
      caller: { userId: i.caller.type === 'user' ? i.caller.id : undefined },
      policy: await this.policy(i.orgId),
    };
    return { request: mergeRequests(layers), outcome: decidePlacement(input) };
  }

  /** The organisation's runners as placement sees them: the hub's live state joined with the runner records. */
  async runners(orgId: OrgId): Promise<PlacementRunner[]> {
    const records = new Map((await this.o.records(orgId)).map((r) => [r.id, r]));
    const infos = this.o.hub
      .runners({ orgId })
      .filter((info) => records.get(info.runnerId)?.status !== 'revoked');
    // A saved credential signs an agent in on the server's own runner, whatever the machine's login says.
    const signedOut = infos
      .filter((i) => i.kind === 'inprocess')
      .flatMap((i) => i.capabilities.backends.filter((b) => b.signedIn === false).map((b) => b.id));
    const saved = new Set<string>();
    for (const id of new Set(signedOut)) if (await this.o.savedKey?.(orgId, id)) saved.add(id);
    return infos.map((info) => {
      const rec = records.get(info.runnerId);
      const c = info.capabilities;
      return {
        id: info.runnerId,
        name: rec?.name ?? (info.kind === 'inprocess' ? 'this server' : info.runnerId),
        kind: info.kind,
        ...(rec?.ownerId ? { ownerId: rec.ownerId } : {}),
        ...(rec?.shared ? { shared: true } : {}),
        connected: info.connected,
        ...(takesNoWork(info) ? { updating: true } : {}),
        backends: c.backends.map((b) => ({
          id: b.id,
          installed: b.installed,
          ...(b.onDemand ? { onDemand: true } : {}),
          signedIn: info.kind === 'inprocess' && saved.has(b.id) ? true : b.signedIn,
        })),
        labels: c.labels,
        ...(info.runId ? { runId: info.runId } : {}),
        capacity: { maxAgents: c.capacity.maxAgents, runningAgents: c.capacity.runningAgents },
        // Its agents can call agents on other runners when its link has the relay on (ADR-0035).
        relay: this.o.hub.supports(info.runnerId, RELAY_AGENT_FEATURE),
        files: this.o.hub.supports(info.runnerId, BUNDLE_FILES_FEATURE),
      };
    });
  }

  private async policy(orgId: OrgId): Promise<PlacementInput['policy']> {
    const { o } = this;
    const org = o.orgPolicy?.(orgId);
    const sandbox = o.hosted ? await o.quotas(orgId).sandboxRefusal() : undefined;
    const refusal = !o.hosted
      ? 'Hosted agents are not set up on this server. An administrator can set them up, or run the agent on your own machine.'
      : org?.allowHosted === false
        ? 'An administrator has turned off hosted agents for this organisation.'
        : sandbox?.message;
    return {
      hosted: {
        allowed: !refusal,
        auto: !refusal && o.hosted?.auto === true,
        ...(refusal ? { refusal } : {}),
        relay: o.hosted?.relay !== false,
      },
      ...(org?.allowedRunners ? { allowedRunners: org.allowedRunners } : {}),
      ...(o.preferClient ? { preferClient: true } : {}),
      ...((await o.sharedServer?.(orgId)) ? { sharedServer: true } : {}),
    };
  }
}

/** The recorded decision for an agent of a run, if any. */
export const decisionOf = (run: Run, agentKey: string | undefined) =>
  agentKey ? run.placement?.agents[agentKey] : undefined;

export interface AgentPlacerOptions {
  planner: ServerPlacementPlanner;
  hub: RunnerHub;
  orgContext: (orgId: OrgId) => OrgContext;
  /** The run and the organisation it belongs to. */
  find: (runId: string) => Promise<{ run: Run; orgId: OrgId } | undefined>;
  /** Writes down a placement decided again. */
  record: (
    orgId: OrgId,
    runId: string,
    placement: NonNullable<Run['placement']>,
  ) => Promise<unknown>;
}

/**
 * The runtime's `place`: an agent starts on the runner its run's placement recorded for it, or in the run's sandbox when it
 * is hosted. If that runner is away and nothing of the run has started yet, the run is placed again from what is connected
 * now (and the new decision is recorded); once agents of the run are running somewhere, a missing runner is a failure the
 * run's runner states handle, never a silent move, because the agents share one workspace. A run with no recorded
 * placement (created before placement was decided) takes the default.
 */
export function agentPlacer(
  o: AgentPlacerOptions,
): NonNullable<RemoteAgentRuntimeOptions['place']> {
  return async (spec, runners, runId) => {
    const found = await o.find(runId);
    const decided = found ? decisionOf(found.run, spec.placementKey) : undefined;
    if (!found || !decided) return defaultRunner(runners, runId);
    const pick = (where: AgentPlacement['where']): string | undefined =>
      where.type === 'hosted'
        ? runners.find(
            (r) => r.kind === 'hosted' && r.connected && servesRun(o.hub, r, runId) && !!r.runId,
          )?.runnerId
        : runners.find((r) => r.runnerId === where.runnerId && r.connected)?.runnerId;
    const first = pick(decided.where);
    if (first) return first;

    const gone =
      decided.where.type === 'hosted'
        ? 'its hosted sandbox is not connected'
        : `${decided.where.name ?? decided.where.runnerId} is not connected`;
    // A runner somebody named (a schedule's machine, or one chosen for the run) is never swapped for another: the agent
    // starts there or not at all, because another machine may not hold the right logins or files.
    const named =
      decided.requested !== 'auto' &&
      !(typeof decided.requested === 'object' && 'labels' in decided.requested);
    if (named && decided.where.type === 'runner')
      throw new RunnerUnavailableError(
        `Runner ${decided.where.runnerId}, which this run was asked to use, is not connected to start ${spec.definition.name}`,
      );
    if (decided.where.type === 'runner' && o.hub.bindingsOfRun(runId).length === 0) {
      const { run, orgId } = found;
      const pack = await o.orgContext(orgId).ports.packs.get(run.pack.id, run.pack.sha);
      if (pack) {
        const again = await o.planner.plan({
          orgId,
          pack,
          request: run.placement?.request,
          orchestrator: run.orchestrator,
          caller: run.createdBy,
          runId,
        });
        if (again.outcome.ok) {
          const next = again.outcome.agents[spec.placementKey!];
          const id = next && next.where.type === 'runner' ? pick(next.where) : undefined;
          if (id) {
            await o.record(orgId, runId, {
              request: run.placement?.request ?? {},
              agents: again.outcome.agents,
              decidedAt: new Date().toISOString(),
            });
            return id;
          }
        }
      }
    }
    throw new RunnerUnavailableError(
      `${spec.definition.name} is set to run where ${gone}. Reconnect it, or place the run elsewhere.`,
    );
  };
}
