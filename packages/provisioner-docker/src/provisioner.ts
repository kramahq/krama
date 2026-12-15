import { randomBytes } from 'node:crypto';
import {
  ProvisioningError,
  type JoinTokenMinter,
  type RecoveryReport,
  type RunnerConnections,
  type RunnerLease,
  type RunnerProvisioner,
  type RunnerRequest,
} from '@kramahq/engine';
import {
  DockerApiError,
  DockerUnreachableError,
  EngineClient,
  httpTransport,
  parseEngineAddress,
  type EngineTransport,
} from './engine-api.js';
import {
  DEFAULT_RESOURCE_POLICY,
  LABEL_EXPIRES,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_RUN,
  LABEL_RUNNER,
  resolveResources,
  sandboxSpec,
  type ResourcePolicy,
} from './spec.js';

export interface DockerProvisionerOptions {
  /** The runner image, e.g. `ghcr.io/kramahq/runner:0.1.0`. Pin a version or a digest. */
  image: string;
  /**
   * Where the sandbox reaches the control plane's runner link, e.g. `ws://host.docker.internal:4747/api/v1/runners/connect`. It is
   * given to the runner as `KRAMA_CONTROL_URL`.
   */
  controlUrl: string;
  /** Mints the one-time token the sandbox joins with (the hub verifies it). */
  tokens: JoinTokenMinter;
  /** How the adapter learns the sandbox has connected (the hub). */
  connections: RunnerConnections;
  /** `DOCKER_HOST`-style address of the engine. Default: the local socket (or named pipe on Windows). */
  host?: string;
  /** Replaces the HTTP transport (tests). */
  transport?: EngineTransport;
  /**
   * Names this control plane's containers, so two servers on one Docker daemon never remove each other's sandboxes.
   * Default `default`.
   */
  owner?: string;
  /** The user-defined network sandboxes join. Created on first use with traffic between sandboxes switched off. */
  network?: string;
  /** `missing` (default): pull when the image is not there. `never`: use what is there. `always`: pull before each run. */
  pull?: 'missing' | 'never' | 'always';
  /** `volume` (default): a labeled volume per run, removed with the sandbox. `tmpfs`: in memory, limited by size. */
  workspace?: 'volume' | 'tmpfs';
  /** An OCI runtime with stronger isolation, such as `runsc` (gVisor) or `kata`. */
  runtime?: string;
  dns?: string[];
  /** Replaces the image's command. For tests and for images that are not the runner image. */
  cmd?: string[];
  /** Map `host.docker.internal` to the host (needed on Linux when `controlUrl` uses it). Default true. */
  hostGateway?: boolean;
  resources?: ResourcePolicy;
  /** How long the sandbox has to connect. Default 60 s. */
  connectTimeoutMs?: number;
  /** How long the join token lives. Default 2 minutes (the sandbox dials in as soon as it starts). */
  tokenTtlMs?: number;
  /** How often a still-running sandbox is checked while waiting for it to connect. Default 1 s. */
  pollMs?: number;
  /** Milliseconds since the epoch. Default the wall clock. */
  now?: () => number;
  /** A line about what the adapter did. It never holds the join token or an environment. */
  log?: (line: string) => void;
}

/** One sandbox this adapter holds, by container id. */
interface Held {
  lease: RunnerLease;
  volume: string | undefined;
}

const nameOf = (runnerId: string): string => `krama-${runnerId.replace(/[^a-zA-Z0-9_.-]/g, '-')}`;

/**
 * One container per run, through the Docker Engine API (Docker or Podman). The container is the same runner image a
 * user's machine would run as a program; it dials out to the control plane, so nothing is published. See `sandboxSpec`
 * for the security settings.
 */
export class DockerProvisioner implements RunnerProvisioner {
  readonly kind = 'docker';
  private readonly engine: EngineClient;
  private readonly held = new Map<string, Held>();
  private readonly owner: string;
  private readonly network: string;
  private reaper: NodeJS.Timeout | undefined;

  constructor(private readonly o: DockerProvisionerOptions) {
    this.engine = new EngineClient(
      o.transport ?? httpTransport(parseEngineAddress(o.host ?? process.env['DOCKER_HOST'])),
    );
    this.owner = o.owner ?? 'default';
    this.network = o.network ?? 'krama-sandbox';
    if (this.network === 'host' || this.network.startsWith('container:'))
      throw new Error('A sandbox never joins the host network or another container');
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  /** Checks the engine answers. Throws `ProvisioningError('unavailable')` when it does not. */
  async check(): Promise<{ version?: string; arch?: string }> {
    try {
      const v = await this.engine.version();
      return { ...(v.Version ? { version: v.Version } : {}), ...(v.Arch ? { arch: v.Arch } : {}) };
    } catch (e) {
      throw this.failure(e, 'reaching the container engine');
    }
  }

  async acquire(
    request: RunnerRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<RunnerLease> {
    const signal = options.signal;
    if (signal?.aborted)
      throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
    const runnerId = `rnr_h_${randomBytes(8).toString('hex')}`;
    const resources = resolveResources(
      request.resources,
      this.o.resources ?? DEFAULT_RESOURCE_POLICY,
    );
    const expiresAt = new Date(this.now() + resources.lifetimeSec * 1000).toISOString();
    const volume = this.o.workspace === 'tmpfs' ? undefined : `${nameOf(runnerId)}-ws`;
    // The token exists in this scope only: it goes into the create call's environment and nowhere else.
    const token = this.o.tokens.mint(
      { orgId: request.orgId, runId: request.runId, runnerId },
      this.o.tokenTtlMs ?? 120_000,
    );
    const scrub = (text: string): string => text.split(token).join('[join-token]');
    let containerId: string | undefined;
    try {
      await this.prepareImage();
      await this.engine.ensureNetwork(this.network, {
        'krama.managed': 'true',
        'krama.owner': this.owner,
      });
      const labels = { ...request.labels };
      const body = sandboxSpec({
        image: this.o.image,
        runnerId,
        orgId: request.orgId,
        runId: request.runId,
        owner: this.owner,
        resources,
        env: {
          KRAMA_CONTROL_URL: this.o.controlUrl,
          KRAMA_JOIN_TOKEN: token,
          KRAMA_RUNNER_ID: runnerId,
          KRAMA_ORG_ID: request.orgId,
          KRAMA_RUN_ID: request.runId,
          // A plain ws:// address reaches the host over the container network; the connector refuses it unless told.
          ...(this.o.controlUrl.startsWith('ws://') || this.o.controlUrl.startsWith('http://')
            ? { KRAMA_ALLOW_INSECURE_LINK: '1' }
            : {}),
          ...(request.backends?.length ? { KRAMA_BACKENDS: request.backends.join(',') } : {}),
        },
        labels,
        expiresAt,
        network: this.network,
        workspaceVolume: volume,
        hostGateway: this.o.hostGateway ?? true,
        dns: this.o.dns,
        runtime: this.o.runtime,
      });
      if (this.o.cmd) body.Cmd = this.o.cmd;
      if (volume)
        await this.engine.createVolume(volume, volumeLabels(this.owner, request, runnerId));
      containerId = await this.engine.createContainer(nameOf(runnerId), body);
      const lease: RunnerLease = {
        runnerId,
        orgId: request.orgId,
        runId: request.runId,
        placement: 'hosted',
        provisioner: this.kind,
        handle: containerId,
        acquiredAt: new Date(this.now()).toISOString(),
        expiresAt,
      };
      this.held.set(containerId, { lease, volume });
      await this.engine.startContainer(containerId);
      this.log(
        `sandbox ${runnerId} started for ${request.runId} (container ${containerId.slice(0, 12)})`,
      );
      await this.untilConnected(runnerId, containerId, signal, scrub);
      return lease;
    } catch (e) {
      // Whatever was created is removed before the failure is reported.
      if (containerId) await this.remove(containerId, volume).catch(() => undefined);
      else if (volume) await this.engine.removeVolume(volume).catch(() => undefined);
      if (e instanceof ProvisioningError) throw e;
      throw this.failure(e, 'starting the sandbox', scrub);
    }
  }

  async release(lease: RunnerLease, reason?: string): Promise<void> {
    const held = this.held.get(lease.handle);
    await this.remove(lease.handle, held?.volume ?? undefined);
    this.log(`sandbox ${lease.runnerId} removed${reason ? ` (${reason.slice(0, 80)})` : ''}`);
  }

  /**
   * Removes the sandboxes (and workspaces) this owner's earlier server left behind. At server start nothing holds any, so
   * all of them go; a caller that does hold some says which with `isHeld`.
   */
  async recover(isHeld?: (runId: string, handle: string) => boolean): Promise<RecoveryReport> {
    const report: RecoveryReport = { removed: [], kept: [], failed: [] };
    const filter = [`${LABEL_MANAGED}=true`, `${LABEL_OWNER}=${this.owner}`];
    const containers = await this.engine.listContainers(filter);
    const keptRunners = new Set<string>();
    for (const c of containers) {
      const runId = c.Labels?.[LABEL_RUN];
      const runner = c.Labels?.[LABEL_RUNNER];
      const expires = Date.parse(c.Labels?.[LABEL_EXPIRES] ?? '');
      const expired = Number.isFinite(expires) && expires <= this.now();
      const held = (this.held.has(c.Id) || (runId ? isHeld?.(runId, c.Id) : false)) === true;
      if (held && !expired) {
        report.kept.push(c.Id);
        if (runner) keptRunners.add(runner);
        continue;
      }
      try {
        await this.remove(c.Id, undefined);
        report.removed.push({
          handle: c.Id,
          ...(runId ? { runId } : {}),
          reason: expired ? 'expired' : c.State && c.State !== 'running' ? 'exited' : 'orphaned',
        });
      } catch (e) {
        report.failed.push({ handle: c.Id, message: errorText(e) });
      }
    }
    // Workspaces whose sandbox is gone.
    for (const v of await this.engine.listVolumes(filter).catch(() => [])) {
      const runner = v.Labels?.[LABEL_RUNNER];
      if (runner && keptRunners.has(runner)) continue;
      await this.engine
        .removeVolume(v.Name)
        .catch((e: unknown) => report.failed.push({ handle: v.Name, message: errorText(e) }));
    }
    if (report.removed.length || report.failed.length)
      this.log(
        `recovered sandboxes: removed ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}`,
      );
    return report;
  }

  /** Removes sandboxes past their lifetime now and then, so a run nobody released cannot hold a container for ever. */
  startReaper(everyMs = 60_000, onError?: (e: unknown) => void): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      this.recover().catch(onError ?? (() => {}));
    }, everyMs);
    this.reaper.unref();
  }

  /** Stops the reaper and removes every sandbox this process holds. */
  async close(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    await Promise.allSettled(
      [...this.held.values()].map((h) => this.release(h.lease, 'server stopping')),
    );
  }

  // ---- internals ----------------------------------------------------------

  private async prepareImage(): Promise<void> {
    const policy = this.o.pull ?? 'missing';
    if (policy === 'never') return;
    if (policy === 'missing' && (await this.engine.imageExists(this.o.image))) return;
    await this.engine.pullImage(this.o.image);
  }

  private async remove(containerId: string, volume: string | undefined): Promise<void> {
    const held = this.held.get(containerId);
    await this.engine.stopContainer(containerId, 10).catch(() => undefined);
    await this.engine.removeContainer(containerId);
    const vol = volume ?? held?.volume;
    if (vol) await this.engine.removeVolume(vol);
    this.held.delete(containerId);
  }

  /** Waits for the hub to see the runner, and stops waiting early when the container has already ended. */
  private async untilConnected(
    runnerId: string,
    containerId: string,
    signal: AbortSignal | undefined,
    scrub: (s: string) => string,
  ): Promise<void> {
    const timeoutMs = this.o.connectTimeoutMs ?? 60_000;
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let exited: Error | undefined;
    const watcher = (async () => {
      while (!stop.signal.aborted) {
        await sleep(this.o.pollMs ?? 1000, stop.signal);
        if (stop.signal.aborted) return;
        const c = await this.engine.inspectContainer(containerId).catch(() => undefined);
        if (c && c.State.Running === false && c.State.Status !== 'created') {
          const tail = scrub(await this.engine.logsTail(containerId, 20).catch(() => ''))
            .trim()
            .slice(-1500);
          exited = new ProvisioningError(
            'failed',
            `The sandbox ${runnerId} exited before it connected (code ${c.State.ExitCode ?? '?'}${
              c.State.OOMKilled ? ', out of memory' : ''
            })${tail ? `: ${tail}` : ''}`,
          );
          stop.abort();
          return;
        }
      }
    })();
    try {
      await this.o.connections.whenConnected(runnerId, { timeoutMs, signal: stop.signal });
    } catch {
      if (exited) throw exited;
      if (signal?.aborted)
        throw new ProvisioningError('canceled', 'Starting the sandbox was canceled');
      throw new ProvisioningError(
        'timeout',
        `The sandbox ${runnerId} did not connect to the control plane within ${Math.round(timeoutMs / 1000)} s`,
      );
    } finally {
      stop.abort();
      signal?.removeEventListener('abort', onAbort);
      await watcher;
    }
  }

  private failure(
    e: unknown,
    doing: string,
    scrub: (s: string) => string = (s) => s,
  ): ProvisioningError {
    const text = scrub(errorText(e));
    if (e instanceof DockerUnreachableError)
      return new ProvisioningError('unavailable', `${text} (while ${doing})`);
    return new ProvisioningError('failed', `Failed ${doing}: ${text}`);
  }
}

function volumeLabels(owner: string, r: RunnerRequest, runnerId: string): Record<string, string> {
  return {
    [LABEL_MANAGED]: 'true',
    [LABEL_OWNER]: owner,
    'krama.org': r.orgId,
    [LABEL_RUN]: r.runId,
    [LABEL_RUNNER]: runnerId,
  };
}

function errorText(e: unknown): string {
  if (e instanceof DockerApiError) return `${e.message} (HTTP ${e.status})`;
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}
