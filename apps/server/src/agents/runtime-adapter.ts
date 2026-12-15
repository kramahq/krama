import type { Agent } from '@kramahq/contract';
import type { AgentFilter, AgentRef, AgentRuntime, EventLog, SpawnSpec } from '@kramahq/engine';
import type { ProcessAgentRuntime, RuntimeAgent, RuntimeEventSink } from '@kramahq/agent-runtime';

/**
 * The agent runtime as the engine sees it. The runtime (`@kramahq/agent-runtime`) is shared by every runner and knows
 * nothing of the control plane, so it has its own types; this adapter turns them into the engine's `AgentRuntime` port
 * and the contract's `Agent`. A local install starts its agents through it, in this process, as before (ADR-0035).
 */
export class EngineAgentRuntime implements AgentRuntime {
  constructor(readonly processes: ProcessAgentRuntime) {}

  /** Stops wrappers a crashed previous server left behind, then starts health checks. */
  start(): Promise<{ reaped: string[] }> {
    return this.processes.start();
  }

  async spawn(spec: SpawnSpec): Promise<Agent> {
    return toAgent(await this.processes.spawn(spec));
  }

  stop(id: string): Promise<void> {
    return this.processes.stop(id);
  }

  async restart(id: string): Promise<Agent> {
    return toAgent(await this.processes.restart(id));
  }

  get(id: string): Agent | undefined {
    const a = this.processes.get(id);
    return a ? toAgent(a) : undefined;
  }

  list(filter?: AgentFilter): Agent[] {
    return this.processes.list(filter).map(toAgent);
  }

  assign(id: string, assignment: Agent['assignment'] | undefined): void {
    this.processes.assign(id, assignment);
  }

  ref(id: string): AgentRef | undefined {
    return this.processes.ref(id);
  }

  shutdown(): Promise<void> {
    return this.processes.shutdown();
  }

  /** Last lines the process printed. */
  logTail(id: string, n?: number): string[] {
    return this.processes.logTail(id, n);
  }
}

/**
 * An agent as the API shows it. The runtime makes its ids with the server's own id generator and keeps the assignment
 * the engine gave it, so the prefixed types hold.
 */
export function toAgent(a: RuntimeAgent): Agent {
  const { assignment, ...rest } = a;
  return {
    ...rest,
    id: a.id as Agent['id'],
    ...(assignment ? { assignment: assignment as NonNullable<Agent['assignment']> } : {}),
    links: {},
  };
}

/** Records what the runtime reports about its agents in the event log, as `agent.*` events. */
export const runtimeEvents = (log: EventLog): RuntimeEventSink => ({
  append: (event) => log.append(event),
});
