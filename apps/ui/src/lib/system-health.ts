import type {
  AgentCheck,
  AgentDefinition,
  AgentHealth,
  AgentHealthState,
  BackendDescriptor,
  MachineHealth,
  Pack,
} from '@kramahq/contract';
import { agentSetup } from './agent-setup';
import type { RunTargetState } from './placement';
import { asObject } from './pack-inputs';

/**
 * How the web app talks about which agents a machine can run. The server says what was looked at and what is wrong; the
 * words for a state, and what a state means for a run about to start, are here.
 */

type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info';

/** The badge of an agent. */
export function healthBadge(a: Pick<AgentHealth, 'state' | 'installing'>): {
  label: string;
  tone: Tone;
  live?: boolean;
} {
  if (a.installing) return { label: 'Installing', tone: 'info', live: true };
  return STATE[a.state];
}

const STATE: Record<AgentHealthState, { label: string; tone: Tone }> = {
  ready: { label: 'Ready', tone: 'ok' },
  first_use: { label: 'Installs when needed', tone: 'neutral' },
  needs_sign_in: { label: 'Needs sign-in', tone: 'warn' },
  problem: { label: 'Not working', tone: 'bad' },
  unknown: { label: 'Not sure', tone: 'neutral' },
};

export const CHECK_WORD: Record<AgentCheck['state'], string> = {
  ok: 'Fine',
  problem: 'Needs attention',
  pending: 'Not needed yet',
  unknown: 'Could not be checked',
};

/** "2 of 5 agents are ready", and how many of the rest need a person. */
export function machineSummary(m: Pick<MachineHealth, 'agents'>): string {
  const ready = m.agents.filter((a) => a.state === 'ready').length;
  const waiting = m.agents.filter((a) => a.state === 'needs_sign_in' || a.state === 'problem');
  const all = m.agents.length;
  if (ready === all) return all === 1 ? 'The agent is ready' : `All ${all} agents are ready`;
  const head = `${ready} of ${all} ${all === 1 ? 'agent' : 'agents'} ready`;
  return waiting.length
    ? `${head}, ${waiting.length} ${waiting.length === 1 ? 'needs' : 'need'} something from you`
    : head;
}

/** When the oldest answer on a machine was given. */
export function checkedAt(m: Pick<MachineHealth, 'agents'>): string | undefined {
  const times = m.agents.flatMap((a) => (a.checkedAt ? [a.checkedAt] : [])).sort();
  return times[0];
}

export const installing = (machines: readonly MachineHealth[] | undefined): boolean =>
  !!machines?.some((m) => m.agents.some((a) => a.installing));

// ---- before a run ----------------------------------------------------------------------

export interface NeededAgent {
  backend: string;
  label: string;
  /** An agent of the pack that uses it brings its own credential, so the machine's sign-in is not what it uses. */
  ownCredential: boolean;
}

type Definitions = readonly Pick<AgentDefinition, 'id' | 'backend'>[];

/** The kinds of agent a pack's team runs on: those reachable from its orchestrator, or its default orchestrator's. */
export function neededAgents(
  pack: Pack,
  backends: readonly BackendDescriptor[],
  definitions: Definitions,
): NeededAgent[] {
  const found = new Map<string, NeededAgent>();
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const agent = pack.agents?.[id];
    const { backend } = agentSetup(agent, [...backends], [...definitions]);
    if (backend && !agent?.external) {
      const d = backends.find((b) => b.id === backend);
      const definition = definitions.find((x) => x.id === agent?.definition);
      const own = bringsCredential(d, agent?.config, definition);
      const was = found.get(backend);
      found.set(backend, {
        backend,
        label: d?.label ?? backend,
        // One agent that relies on the machine's sign-in is enough to need it.
        ownCredential: own && (was?.ownCredential ?? true),
      });
    }
    agent?.subAgents?.forEach((child) => visit(child.agent));
  };
  if (pack.orchestrator) visit(pack.orchestrator);
  return [...found.values()];
}

function bringsCredential(
  d: BackendDescriptor | undefined,
  config: Record<string, unknown> | undefined,
  definition: Definitions[number] | undefined,
): boolean {
  const modes = d?.auth?.modes ?? [];
  const secrets = definition?.backend.secrets ?? {};
  if (modes.some((m) => m.env.some((name) => name in secrets))) return true;
  const section = {
    ...(d ? asObject(config?.[d.providerKey]) : undefined),
    ...definition?.backend.options,
  };
  return modes.some((m) => m.options.some((key) => section[key.split('.')[0]!] !== undefined));
}

export interface Readiness extends NeededAgent {
  health: AgentHealth;
  machine: MachineHealth;
  /** Whether a run that needs it would stop: a person has something to do first. */
  blocked: boolean;
}

const BEST: AgentHealthState[] = ['ready', 'unknown', 'first_use', 'needs_sign_in', 'problem'];

/**
 * What the machines a run can use say about the agents it needs. Of several machines the one that is best off counts,
 * because that is where the run goes. Says nothing where that cannot be told: hosted sandboxes bring their own tools.
 */
export function readiness(
  needed: readonly NeededAgent[],
  machines: readonly MachineHealth[],
  target: RunTargetState,
  hosted: boolean,
): Readiness[] {
  if (target.runOn === 'hosted' || (hosted && target.runOn === 'auto')) return [];
  const usable = machines.filter(
    (m) =>
      m.online &&
      (target.runOn === 'laptop' ? m.id === target.machineId : m.kind === 'server' || m.mine),
  );
  return needed.flatMap((n) => {
    const best = usable
      .flatMap((machine) => {
        const health = machine.agents.find((a) => a.backend === n.backend);
        return health ? [{ machine, health }] : [];
      })
      .sort((a, b) => BEST.indexOf(a.health.state) - BEST.indexOf(b.health.state))[0];
    if (!best) return [];
    const { state } = best.health;
    return [
      {
        ...n,
        ...best,
        blocked: state === 'problem' || (state === 'needs_sign_in' && !n.ownCredential),
      },
    ];
  });
}

/** The machine in a sentence: "this server" or its own name. */
export const machineName = (m: Pick<MachineHealth, 'kind' | 'name'>): string =>
  m.kind === 'server' ? 'this server' : m.name;
