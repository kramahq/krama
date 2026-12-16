import http from 'node:http';

/**
 * A small client for the Docker Engine API (also served by Podman's compatibility socket), over plain HTTP: a Unix
 * socket, a Windows named pipe, or TCP. Nothing in it logs a request body (a body may hold the join token), and an error
 * carries the engine's own message, never the request.
 */

/** The API version asked for. Docker 20.10 and later, and Podman 4 and later, answer it. */
export const API_VERSION = 'v1.41';

export interface EngineRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** The path without the version prefix, e.g. `/containers/create`. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
}

export interface EngineResponse {
  status: number;
  /** The body as UTF-8 text. */
  body: string;
  /** The body's bytes, when they matter (the multiplexed log stream). */
  raw?: Buffer;
}

/** Sends one request. Tests replace it with an in-memory engine. */
export type EngineTransport = (req: EngineRequest) => Promise<EngineResponse>;

export class DockerApiError extends Error {
  override name = 'DockerApiError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  get notFound(): boolean {
    return this.status === 404;
  }
}

/** The engine could not be reached at all (no socket, refused, timed out). */
export class DockerUnreachableError extends Error {
  override name = 'DockerUnreachableError';
}

export type EngineAddress =
  { kind: 'socket'; path: string } | { kind: 'tcp'; host: string; port: number };

/**
 * `unix:///var/run/docker.sock`, `npipe:////./pipe/docker_engine`, `tcp://host:2375` (the forms `DOCKER_HOST` takes), or a
 * bare path to a socket. TLS is not spoken here: use the socket, or a proxy in front of TCP that you trust.
 */
export function parseEngineAddress(host: string | undefined): EngineAddress {
  const raw = (host ?? '').trim();
  if (!raw)
    return {
      kind: 'socket',
      path: process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock',
    };
  if (raw.startsWith('unix://')) return { kind: 'socket', path: raw.slice('unix://'.length) };
  if (raw.startsWith('npipe://')) return { kind: 'socket', path: raw.slice('npipe://'.length) };
  if (raw.startsWith('tcp://') || raw.startsWith('http://')) {
    const u = new URL(raw.replace(/^tcp:/, 'http:'));
    return { kind: 'tcp', host: u.hostname, port: Number(u.port || 2375) };
  }
  if (raw.startsWith('https://') || raw.startsWith('ssh://'))
    throw new Error(`Unsupported Docker host "${raw.split('://')[0]}://": use a socket or tcp://`);
  return { kind: 'socket', path: raw };
}

export function httpTransport(address: EngineAddress): EngineTransport {
  return (req) =>
    new Promise<EngineResponse>((resolve, reject) => {
      const qs = Object.entries(req.query ?? {})
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      const options: http.RequestOptions = {
        method: req.method,
        path: `/${API_VERSION}${req.path}${qs ? `?${qs}` : ''}`,
        headers: {
          Host: 'docker',
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
            : {}),
        },
        ...(address.kind === 'socket'
          ? { socketPath: address.path }
          : { host: address.host, port: address.port }),
      };
      const r = http.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, body: raw.toString('utf8'), raw });
        });
        res.on('error', reject);
      });
      r.setTimeout(req.timeoutMs ?? 60_000, () =>
        r.destroy(new DockerUnreachableError('The Docker engine did not answer in time')),
      );
      r.on('error', (e) =>
        reject(
          e instanceof DockerUnreachableError
            ? e
            : new DockerUnreachableError(`Cannot reach the Docker engine: ${(e as Error).message}`),
        ),
      );
      if (payload) r.write(payload);
      r.end();
    });
}

// ---- Types of what the engine answers (only the fields used) -------------------------------------------------------

export interface ContainerState {
  Status?: string;
  Running?: boolean;
  ExitCode?: number;
  OOMKilled?: boolean;
  Error?: string;
}

export interface ContainerSummary {
  Id: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
}

export interface VolumeSummary {
  Name: string;
  Labels?: Record<string, string> | null;
}

/** The body of `POST /containers/create`, as far as this adapter sets it. */
export interface CreateContainerBody {
  Image: string;
  User: string;
  Env: string[];
  Labels: Record<string, string>;
  Cmd?: string[];
  Hostname?: string;
  AttachStdin: false;
  AttachStdout: false;
  AttachStderr: false;
  Tty: false;
  OpenStdin: false;
  StopTimeout: number;
  NetworkDisabled?: boolean;
  HostConfig: {
    Privileged: false;
    ReadonlyRootfs: true;
    CapDrop: string[];
    SecurityOpt: string[];
    Memory: number;
    MemorySwap: number;
    NanoCpus: number;
    PidsLimit: number;
    Ulimits: { Name: string; Soft: number; Hard: number }[];
    Tmpfs: Record<string, string>;
    Mounts: {
      Type: 'volume' | 'tmpfs';
      Source?: string;
      Target: string;
      ReadOnly: boolean;
      VolumeOptions?: { Labels: Record<string, string>; NoCopy: false };
      TmpfsOptions?: { SizeBytes: number; Mode: number };
    }[];
    NetworkMode: string;
    ExtraHosts: string[];
    Dns?: string[];
    IpcMode: 'private';
    CgroupnsMode: 'private';
    PublishAllPorts: false;
    AutoRemove: false;
    RestartPolicy: { Name: 'no' };
    LogConfig: { Type: 'json-file'; Config: Record<string, string> };
    Runtime?: string;
  };
}

const json = <T>(res: EngineResponse): T => (res.body ? (JSON.parse(res.body) as T) : ({} as T));

export class EngineClient {
  constructor(private readonly send: EngineTransport) {}

  private async call(
    req: EngineRequest,
    ok: readonly number[] = [200, 201, 204],
  ): Promise<EngineResponse> {
    const res = await this.send(req);
    if (!ok.includes(res.status)) {
      let message = `Docker answered ${res.status}`;
      try {
        const m = (JSON.parse(res.body) as { message?: unknown }).message;
        if (typeof m === 'string') message = m.slice(0, 500);
      } catch {
        // not JSON: keep the status alone
      }
      throw new DockerApiError(res.status, message);
    }
    return res;
  }

  async version(): Promise<{ Version?: string; Os?: string; Arch?: string }> {
    return json(await this.call({ method: 'GET', path: '/version', timeoutMs: 5000 }));
  }

  async imageExists(image: string): Promise<boolean> {
    const res = await this.call(
      { method: 'GET', path: `/images/${encodeURI(image)}/json` },
      [200, 404],
    );
    return res.status === 200;
  }

  async pullImage(image: string): Promise<void> {
    const at = image.lastIndexOf(':');
    const slash = image.lastIndexOf('/');
    const [from, tag] = image.includes('@')
      ? [image, undefined]
      : at > slash
        ? [image.slice(0, at), image.slice(at + 1)]
        : [image, 'latest'];
    const res = await this.call({
      method: 'POST',
      path: '/images/create',
      query: { fromImage: from, tag },
      timeoutMs: 600_000,
    });
    // A pull reports failure inside a 200 stream.
    for (const line of res.body.split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { error?: string };
        if (m.error)
          throw new DockerApiError(500, `Pulling ${image} failed: ${m.error.slice(0, 300)}`);
      } catch (e) {
        if (e instanceof DockerApiError) throw e;
      }
    }
  }

  async createContainer(name: string, body: CreateContainerBody): Promise<string> {
    const res = await this.call({
      method: 'POST',
      path: '/containers/create',
      query: { name },
      body,
    });
    return json<{ Id: string }>(res).Id;
  }

  async startContainer(id: string): Promise<void> {
    await this.call({ method: 'POST', path: `/containers/${id}/start` }, [204, 304]);
  }

  async stopContainer(id: string, timeoutSec: number): Promise<void> {
    await this.call(
      {
        method: 'POST',
        path: `/containers/${id}/stop`,
        query: { t: timeoutSec },
        timeoutMs: (timeoutSec + 30) * 1000,
      },
      [204, 304, 404],
    );
  }

  /** Removes a container and its anonymous volumes. A container already gone (or being removed) is not an error. */
  async removeContainer(id: string): Promise<void> {
    try {
      await this.call(
        { method: 'DELETE', path: `/containers/${id}`, query: { force: true, v: true } },
        [204, 404],
      );
    } catch (e) {
      if (e instanceof DockerApiError && e.status === 409 && /already in progress/i.test(e.message))
        return;
      throw e;
    }
  }

  async inspectContainer(id: string): Promise<{ Id: string; State: ContainerState } | undefined> {
    const res = await this.call({ method: 'GET', path: `/containers/${id}/json` }, [200, 404]);
    return res.status === 404 ? undefined : json(res);
  }

  async listContainers(labels: string[]): Promise<ContainerSummary[]> {
    const res = await this.call({
      method: 'GET',
      path: '/containers/json',
      query: { all: true, filters: JSON.stringify({ label: labels }) },
    });
    return json<ContainerSummary[]>(res);
  }

  /** The last lines the container wrote, as text. The engine multiplexes streams: the 8-byte frame headers are removed. */
  async logsTail(id: string, lines: number): Promise<string> {
    const res = await this.call(
      {
        method: 'GET',
        path: `/containers/${id}/logs`,
        query: { stdout: true, stderr: true, tail: lines },
      },
      [200, 404],
    );
    if (res.status === 404) return '';
    return demux(res.raw ?? Buffer.from(res.body));
  }

  async ensureNetwork(name: string, labels: Record<string, string>): Promise<void> {
    const found = await this.call(
      { method: 'GET', path: `/networks/${encodeURIComponent(name)}` },
      [200, 404],
    );
    if (found.status === 200) return;
    try {
      await this.call({
        method: 'POST',
        path: '/networks/create',
        body: {
          Name: name,
          Driver: 'bridge',
          CheckDuplicate: true,
          Labels: labels,
          // Sandboxes of different runs (and organisations) never talk to each other over this network.
          Options: { 'com.docker.network.bridge.enable_icc': 'false' },
        },
      });
    } catch (e) {
      // Two runs created it at once.
      if (!(e instanceof DockerApiError && e.status === 409)) throw e;
    }
  }

  async createVolume(name: string, labels: Record<string, string>): Promise<void> {
    await this.call({
      method: 'POST',
      path: '/volumes/create',
      body: { Name: name, Labels: labels },
    });
  }

  async removeVolume(name: string): Promise<void> {
    try {
      await this.call(
        { method: 'DELETE', path: `/volumes/${encodeURIComponent(name)}` },
        [204, 404],
      );
    } catch (e) {
      // Still attached to a container being removed: the next sweep takes it.
      if (e instanceof DockerApiError && e.status === 409) return;
      throw e;
    }
  }

  async listVolumes(labels: string[]): Promise<VolumeSummary[]> {
    const res = await this.call({
      method: 'GET',
      path: '/volumes',
      query: { filters: JSON.stringify({ label: labels }) },
    });
    return json<{ Volumes?: VolumeSummary[] | null }>(res).Volumes ?? [];
  }
}

function demux(buf: Buffer): string {
  // A multiplexed stream starts with a header whose first byte is 0, 1 or 2 and bytes 1 to 3 are zero.
  if (
    buf.length < 8 ||
    ![0, 1, 2].includes(buf[0]!) ||
    buf[1] !== 0 ||
    buf[2] !== 0 ||
    buf[3] !== 0
  )
    return buf.toString('utf8');
  const out: string[] = [];
  for (let i = 0; i + 8 <= buf.length;) {
    const n = buf.readUInt32BE(i + 4);
    out.push(buf.subarray(i + 8, i + 8 + n).toString('utf8'));
    i += 8 + n;
  }
  return out.join('');
}
