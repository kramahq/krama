import type {
  RunnerConnections,
  RunnerLease,
  RunnerProvisioner,
  RunnerRequest,
} from '../ports/provisioner.js';

export interface InProcessProvisionerOptions {
  /** The runner that lives in the server process. */
  runnerId: string;
  /** The organisation it belongs to (the built-in one). */
  orgId: string;
  connections?: RunnerConnections;
  /** How long to wait for it to be connected. Default 10 s. */
  timeoutMs?: number;
  now?: () => Date;
}

/**
 * The `inprocess` adapter of a local install: there is one runner, in the server process, started with the server. It is
 * shared by every run, so acquiring it creates nothing and releasing it removes nothing.
 */
export class InProcessProvisioner implements RunnerProvisioner {
  readonly kind = 'inprocess';

  constructor(private readonly o: InProcessProvisionerOptions) {}

  async acquire(
    request: RunnerRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<RunnerLease> {
    if (request.orgId !== this.o.orgId)
      throw new Error(`The in-process runner serves ${this.o.orgId} only`);
    await this.o.connections?.whenConnected(this.o.runnerId, {
      timeoutMs: this.o.timeoutMs ?? 10_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      runnerId: this.o.runnerId,
      orgId: request.orgId,
      runId: request.runId,
      placement: 'inprocess',
      provisioner: this.kind,
      handle: this.o.runnerId,
      acquiredAt: (this.o.now?.() ?? new Date()).toISOString(),
    };
  }

  async release(): Promise<void> {
    // The runner outlives the run.
  }
}
