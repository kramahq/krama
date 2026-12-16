import type {
  AgentPlacement,
  BackendAuth,
  BackendAuthMode,
  PlacementRequest,
  PlacementTarget,
  PlacementWhere,
} from '@kramahq/contract';
import { checkCredentialPlacement, type PlacementKind } from './credential-placement.js';

/**
 * Placement (ADR-0035, OD8): where each agent of a run runs, hosted or on a runner. Everything here is pure, like the graph
 * code: it reads its input and nothing else, so every rule is a fast test. The server gathers the input (the graph, the
 * runners, the policy) and applies the answer; this decides.
 */

/** One agent of the run, as placement needs to see it. */
export interface PlacementAgent {
  /** Its id in the pack's graph (`orchestrator` for a run without one). */
  id: string;
  /** As a person knows it. Named in refusals. */
  name: string;
  backend: { id: string; auth?: BackendAuth | undefined };
  /** The sign-in mode its definition or pack states. Absent: whatever the backend's own login provides. */
  mode?: BackendAuthMode | undefined;
  /** What was asked for after the run's, the pack's and the server's wishes were put together. */
  target: PlacementTarget;
  /**
   * The agents it calls directly, from its own process (native delegation). Such a call needs both on one runner until
   * calls across runners are relayed (M13.5b). A call through Krama's own tools (relay mode) is not listed here.
   */
  calls: readonly string[];
}

/** One runner that could take agents, as the registry and the runner's own report describe it. */
export interface PlacementRunner {
  id: string;
  name?: string | undefined;
  kind: PlacementKind;
  /** Who attached it (a personal runner). Absent: nobody in particular (the server's own runner, a development runner). */
  ownerId?: string | undefined;
  /** Other people of the organisation may use it. */
  shared?: boolean | undefined;
  connected: boolean;
  backends: readonly { id: string; installed: boolean; signedIn: boolean | 'unknown' }[];
  labels: readonly string[];
  /** The one run it exists for (a sandbox). Another run never uses it. */
  runId?: string | undefined;
  capacity?: { maxAgents: number; runningAgents: number } | undefined;
}

export interface PlacementPolicy {
  /** Whether agents may run in the service's sandboxes at all (configured, allowed by the organisation). */
  hosted: {
    allowed: boolean;
    /** Whether `auto` may choose hosted for an agent that has an organisation credential. */
    auto: boolean;
    /** Why it is not available, when it is not (no provisioner, the sandbox quota is used up). */
    refusal?: string | undefined;
  };
  /** The runners the organisation allows. Absent: every one of its own. */
  allowedRunners?: readonly string[] | undefined;
  /** Development: a connected machine of a person is preferred to every other place, hosted included. */
  preferClient?: boolean | undefined;
}

export interface PlacementInput {
  runId?: string | undefined;
  agents: readonly PlacementAgent[];
  runners: readonly PlacementRunner[];
  /** Who the run is for: the owner of the run. Their own runners are theirs to use. */
  caller: { userId?: string | undefined };
  policy: PlacementPolicy;
}

export type PlacementRefusalReason =
  /** Nothing can run the agent. */
  | 'no_place'
  /** Agents that call each other must share a runner, and no runner takes them all. */
  | 'cannot_share';

export interface PlacementRefusal {
  reason: PlacementRefusalReason;
  /** The agents the refusal is about. */
  agents: string[];
  /** For a person: what is wrong and what to do. */
  message: string;
  /** For an administrator: every place that was looked at and why it did not fit. */
  detail: string;
}

export type PlacementOutcome =
  | { ok: true; agents: Record<string, AgentPlacement>; warnings: string[] }
  | {
      ok: false;
      refusals: PlacementRefusal[];
      /**
       * Whether the run could be placed if the runners that are away were connected. A schedule or webhook may wait for
       * them (up to its own deadline) instead of failing; a person starting a run by hand is told now.
       */
      runnerOffline: boolean;
    };

// ---- What was asked ----------------------------------------------------------------------------------------------

/**
 * The target of one agent: the first layer that says something about it, most specific first. A layer is the run's
 * request, then the pack's, then the server's; in each, the agent's own entry, then `orchestrator`, then `default`.
 */
export function targetOf(
  agentId: string,
  isOrchestrator: boolean,
  layers: readonly (PlacementRequest | undefined)[],
): PlacementTarget {
  for (const l of layers) {
    if (!l) continue;
    const own = l.agents?.[agentId] ?? (isOrchestrator ? l.orchestrator : undefined) ?? l.default;
    if (own) return own;
  }
  return 'auto';
}

/** Merges layers into one request (the first layer wins per field), for the record on a run. */
export function mergeRequests(layers: readonly (PlacementRequest | undefined)[]): PlacementRequest {
  const out: PlacementRequest = {};
  for (const l of [...layers].reverse()) {
    if (!l) continue;
    if (l.default) out.default = l.default;
    if (l.orchestrator) out.orchestrator = l.orchestrator;
    if (l.agents) out.agents = { ...out.agents, ...l.agents };
  }
  return out;
}

/** The target as a person would say it. */
export function describeTarget(t: PlacementTarget): string {
  if (t === 'auto') return 'automatic';
  if (t === 'hosted') return 'hosted';
  if ('runner' in t) return `runner ${t.runner}`;
  return `a runner labelled ${t.labels.join(', ')}`;
}

// ---- The decision ------------------------------------------------------------------------------------------------

interface Place {
  key: string;
  where: PlacementWhere;
  label: string;
  runner?: PlacementRunner;
}

interface Choice {
  place: Place;
  warnings: string[];
}

const HOSTED_KEY = 'hosted';
const HOSTED_LABEL = 'a hosted sandbox';

const hostedPlace = (): Place => ({
  key: HOSTED_KEY,
  where: { type: 'hosted' },
  label: HOSTED_LABEL,
});

const runnerPlace = (r: PlacementRunner): Place => ({
  key: `runner:${r.id}`,
  where: {
    type: 'runner',
    runnerId: r.id,
    ...(r.name ? { name: r.name } : {}),
    kind: r.kind,
  },
  label: r.name ?? r.id,
  runner: r,
});

const MODE_TEXT: Record<BackendAuthMode, string> = {
  apiKey: 'an API key',
  cloudCredential: 'a cloud credential',
  subscriptionLogin: 'a subscription login',
};

/** The mode the agent will sign in with: its own statement, else the backend's default. `undefined`: nothing says. */
const effectiveMode = (a: PlacementAgent): BackendAuthMode | undefined =>
  a.mode ?? a.backend.auth?.default;

/** Whether the agent can only sign in on a person's own machine (or nothing proves it can anywhere else). */
const needsOwnMachine = (a: PlacementAgent): boolean => {
  const m = effectiveMode(a);
  return m === undefined || m === 'subscriptionLogin';
};

/** Whether a place takes the agent, and why not. Nothing here looks at where the agent's callers are. */
function check(
  a: PlacementAgent,
  p: Place,
  i: PlacementInput,
): { ok: true; warnings: string[] } | { ok: false; why: string } {
  const credential = checkCredentialPlacement({
    agent: { name: a.name },
    backend: a.backend,
    mode: a.mode,
    runner: p.where.type === 'hosted' ? 'hosted' : p.where.kind,
  });
  if (!credential.ok) return { ok: false, why: credential.message };
  if (p.where.type === 'hosted') {
    if (!i.policy.hosted.allowed)
      return {
        ok: false,
        why: i.policy.hosted.refusal ?? 'Hosted agents are not available for this organisation.',
      };
    return { ok: true, warnings: [] };
  }
  const r = p.runner!;
  if (r.kind === 'hosted')
    return {
      ok: false,
      why: `${p.label} is a sandbox that belongs to its own run; choose hosted.`,
    };
  if (i.policy.allowedRunners && !i.policy.allowedRunners.includes(r.id))
    return { ok: false, why: `${p.label} is not one of the runners the organisation allows.` };
  if (r.runId && r.runId !== i.runId)
    return { ok: false, why: `${p.label} was made for another run.` };
  if (!r.connected)
    return { ok: false, why: `${p.label} is not connected. Start it, then try again.` };
  if (r.kind === 'client' && r.ownerId && r.ownerId !== i.caller.userId && !r.shared)
    return {
      ok: false,
      why: `${p.label} belongs to someone else and is not shared. Use one of your own machines.`,
    };
  const b = r.backends.find((x) => x.id === a.backend.id);
  if (!b || !b.installed)
    return { ok: false, why: `${a.backend.id} is not installed on ${p.label}.` };
  const warnings: string[] = [];
  // An agent that signs in with a key or a cloud credential does not need the machine's own login.
  const mode = effectiveMode(a);
  const needsLogin = mode === undefined || mode === 'subscriptionLogin';
  if (needsLogin && b.signedIn === false)
    return {
      ok: false,
      why: `${a.backend.id} is not signed in on ${p.label}. Sign in there, then try again.`,
    };
  if (needsLogin && b.signedIn === 'unknown')
    warnings.push(
      `${p.label} could not say whether ${a.backend.id} is signed in; it was not checked.`,
    );
  if (r.capacity && r.capacity.runningAgents >= r.capacity.maxAgents)
    return { ok: false, why: `${p.label} is running as many agents as it takes.` };
  return { ok: true, warnings };
}

/** Lower is better. Hosted and each runner, for an agent with no say. */
function rank(a: PlacementAgent, p: Place, i: PlacementInput): number {
  const mine = (r: PlacementRunner) => !r.ownerId || r.ownerId === i.caller.userId;
  const tier = (p2: Place): 'own' | 'inprocess' | 'shared' | 'hosted' => {
    if (p2.where.type === 'hosted') return 'hosted';
    if (p2.runner!.kind === 'inprocess') return 'inprocess';
    return mine(p2.runner!) ? 'own' : 'shared';
  };
  const order: ('own' | 'inprocess' | 'shared' | 'hosted')[] =
    !needsOwnMachine(a) && !i.policy.preferClient && i.policy.hosted.auto
      ? ['hosted', 'own', 'inprocess', 'shared']
      : ['own', 'inprocess', 'shared', 'hosted'];
  return order.indexOf(tier(p));
}

const matchesTarget = (t: PlacementTarget, p: Place): boolean => {
  if (t === 'auto') return true;
  if (t === 'hosted') return p.where.type === 'hosted';
  if (p.where.type === 'hosted') return false;
  if ('runner' in t) return p.where.runnerId === t.runner;
  return t.labels.every((l) => p.runner!.labels.includes(l));
};

/** Whether `auto` may take this place at all. Hosted only when the organisation lets it. */
const autoMayUse = (p: Place, i: PlacementInput): boolean =>
  p.where.type !== 'hosted' || i.policy.hosted.auto;

interface Evaluated {
  choices: Choice[];
  considered: AgentPlacement['considered'];
  /** Why there is none, when there is none. */
  refusal?: { message: string; detail: string };
}

function evaluate(a: PlacementAgent, i: PlacementInput): Evaluated {
  const all = [hostedPlace(), ...i.runners.filter((r) => r.kind !== 'hosted').map(runnerPlace)];
  // A sandbox kind is only reachable as `hosted`; naming one by id still gets an answer.
  const named =
    a.target !== 'auto' && a.target !== 'hosted' && 'runner' in a.target
      ? i.runners.filter(
          (r) => r.kind === 'hosted' && r.id === (a.target as { runner: string }).runner,
        )
      : [];
  const places = [...all, ...named.map(runnerPlace)].filter((p) => matchesTarget(a.target, p));
  const considered: AgentPlacement['considered'] = [];
  const choices: (Choice & { r: number; n: number })[] = [];
  places.forEach((p, n) => {
    if (a.target === 'auto' && !autoMayUse(p, i)) {
      considered.push({
        place: p.label,
        ok: false,
        why: 'Automatic placement does not use hosted sandboxes here; ask for hosted to use one.',
      });
      return;
    }
    const c = check(a, p, i);
    considered.push({ place: p.label, ok: c.ok, why: c.ok ? 'can run it' : c.why });
    if (c.ok) choices.push({ place: p, warnings: c.warnings, r: rank(a, p, i), n });
  });
  choices.sort((x, y) => x.r - y.r || x.n - y.n);
  const out: Evaluated = {
    choices: choices.map(({ place, warnings }) => ({ place, warnings })),
    considered,
  };
  if (out.choices.length === 0) out.refusal = refusalFor(a, places, considered);
  return out;
}

function refusalFor(
  a: PlacementAgent,
  places: Place[],
  considered: AgentPlacement['considered'],
): { message: string; detail: string } {
  const detail = considered.length
    ? considered.map((c) => `${c.place}: ${c.why}`).join('\n')
    : `Nothing matches ${describeTarget(a.target)}.`;
  if (a.target !== 'auto' && a.target !== 'hosted') {
    if (places.length === 0)
      return {
        message:
          'runner' in a.target
            ? `${a.name} is set to run on ${a.target.runner}, which is not one of the runners available to you.`
            : `${a.name} is set to run on a runner labelled ${a.target.labels.join(', ')}, and none is available to you.`,
        detail,
      };
    return { message: `${a.name} cannot run there: ${considered[0]!.why}`, detail };
  }
  if (a.target === 'hosted')
    return { message: `${a.name} cannot run hosted: ${considered[0]!.why}`, detail };
  // Automatic: say the thing that would fix it.
  const own = needsOwnMachine(a);
  const runnerReasons = considered.filter((c) => c.place !== HOSTED_LABEL);
  if (own)
    return {
      message: `${a.name} signs in with ${MODE_TEXT.subscriptionLogin}, which works only on your own machine, and none of your machines can run it right now. ${
        runnerReasons[0]?.why ?? 'Connect a runner on your machine, then try again.'
      }`,
      detail,
    };
  return {
    message: `${a.name} cannot be placed anywhere right now. ${considered[0]?.why ?? 'No runner is connected.'}`,
    detail,
  };
}

/** Why an agent is where it is, in one sentence. */
function reasonFor(
  a: PlacementAgent,
  c: Choice,
  i: PlacementInput,
  together?: readonly string[],
): string {
  const where = c.place.where.type === 'hosted' ? 'in a hosted sandbox' : `on ${c.place.label}`;
  const mode = effectiveMode(a);
  const asked = a.target !== 'auto';
  const base = asked
    ? `Runs ${where}, as it was set.`
    : c.place.where.type === 'hosted'
      ? `Runs ${where}: it signs in with ${mode ? MODE_TEXT[mode] : 'an organisation credential'} the organisation provides.`
      : needsOwnMachine(a)
        ? `Runs ${where}: it signs in with a subscription login, which works only on your own machine.`
        : i.policy.preferClient
          ? `Runs ${where}, the machine preferred for this install.`
          : `Runs ${where}, the machine that is available.`;
  return together?.length
    ? `${base} Kept together with ${together.join(', ')}, which it calls or is called by directly.`
    : base;
}

/** Agents that call each other, as groups of ids. An agent that calls nobody and is called by nobody is a group of one. */
function groups(agents: readonly PlacementAgent[]): string[][] {
  const ids = new Set(agents.map((a) => a.id));
  const parent = new Map([...ids].map((id) => [id, id]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  for (const a of agents) for (const c of a.calls) if (ids.has(c)) parent.set(find(a.id), find(c));
  const out = new Map<string, string[]>();
  for (const a of agents)
    (out.get(find(a.id)) ?? out.set(find(a.id), []).get(find(a.id))!).push(a.id);
  return [...out.values()];
}

/**
 * Decides where every agent runs, or says why it cannot be. Per agent: a hosted agent never signs in with a subscription,
 * a personal runner only takes its owner's runs (unless shared), a runner must have the backend installed and signed in
 * (`unknown` is allowed with a warning), a disconnected runner is never chosen, and `auto` puts a subscription agent on
 * the owner's connected machine and an agent with an organisation credential hosted (when the organisation lets it).
 * Across agents: those that call each other directly stay on one runner, or the run is refused naming them, until calls
 * across runners are relayed (M13.5b).
 */
export function decidePlacement(input: PlacementInput): PlacementOutcome {
  const r = decideNow(input);
  if (r.ok) return r;
  // Would it work with every runner that is away back? Then the only thing in the way is that they are offline.
  const away = input.runners.some((x) => !x.connected && x.kind !== 'hosted');
  if (!away) return r;
  const again = decideNow({
    ...input,
    runners: input.runners.map((x) => ({ ...x, connected: true })),
  });
  return again.ok ? { ...r, runnerOffline: true } : r;
}

function decideNow(input: PlacementInput): PlacementOutcome {
  const byId = new Map(input.agents.map((a) => [a.id, a]));
  const evaluated = new Map(input.agents.map((a) => [a.id, evaluate(a, input)]));
  const refusals: PlacementRefusal[] = [];
  for (const a of input.agents) {
    const e = evaluated.get(a.id)!;
    if (e.refusal) refusals.push({ reason: 'no_place', agents: [a.id], ...e.refusal });
  }
  if (refusals.length) return { ok: false, refusals, runnerOffline: false };

  const chosen = new Map<string, { choice: Choice; together: string[] }>();
  for (const group of groups(input.agents)) {
    if (group.length === 1) {
      const id = group[0]!;
      chosen.set(id, { choice: evaluated.get(id)!.choices[0]!, together: [] });
      continue;
    }
    // The places every one of them can use.
    const common = evaluated
      .get(group[0]!)!
      .choices.map((c) => c.place.key)
      .filter((k) =>
        group.every((id) => evaluated.get(id)!.choices.some((c) => c.place.key === k)),
      );
    if (common.length === 0) {
      const names = group.map((id) => byId.get(id)!.name);
      const where = group
        .map((id) => {
          const e = evaluated.get(id)!;
          return `${byId.get(id)!.name}: ${e.choices.map((c) => c.place.label).join(' or ')}`;
        })
        .join('; ');
      refusals.push({
        reason: 'cannot_share',
        agents: group,
        message: `${names.slice(0, -1).join(', ')} and ${names.at(-1)} call each other directly, so they must run on the same runner, and no runner can run all of them (${where}). Place them together, or use Krama relay delegation.`,
        detail: group
          .map(
            (id) =>
              `${id}:\n${evaluated
                .get(id)!
                .considered.map((c) => `  ${c.place}: ${c.why}`)
                .join('\n')}`,
          )
          .join('\n'),
      });
      continue;
    }
    // The most constrained agent chooses among the common places; the others follow.
    const lead = [...group].sort(
      (x, y) => evaluated.get(x)!.choices.length - evaluated.get(y)!.choices.length,
    )[0]!;
    const pick = evaluated.get(lead)!.choices.find((c) => common.includes(c.place.key))!;
    for (const id of group)
      chosen.set(id, {
        choice: evaluated.get(id)!.choices.find((c) => c.place.key === pick.place.key)!,
        together: group.filter((g) => g !== id).map((g) => byId.get(g)!.name),
      });
  }
  if (refusals.length) return { ok: false, refusals, runnerOffline: false };

  const agents: Record<string, AgentPlacement> = {};
  const warnings = new Set<string>();
  for (const a of input.agents) {
    const { choice, together } = chosen.get(a.id)!;
    const mode = effectiveMode(a);
    for (const w of choice.warnings) warnings.add(w);
    agents[a.id] = {
      agentId: a.id,
      requested: a.target,
      where: choice.place.where,
      reason: reasonFor(a, choice, input, together),
      ...(mode ? { mode } : {}),
      considered: evaluated.get(a.id)!.considered,
      warnings: choice.warnings,
    };
  }
  return { ok: true, agents, warnings: [...warnings] };
}
