import type {
  EngineRequest,
  EngineResponse,
  EngineTransport,
  CreateContainerBody,
} from '../src/index.js';

export interface FakeContainer {
  id: string;
  name: string;
  body: CreateContainerBody;
  running: boolean;
  exitCode?: number;
  logs: string;
}

/** An in-memory Docker engine: just enough of the API for the adapter. Records every request it was sent. */
export class FakeEngine {
  containers = new Map<string, FakeContainer>();
  volumes = new Map<string, Record<string, string>>();
  networks = new Map<string, unknown>();
  images = new Set<string>(['krama/runner:test']);
  requests: EngineRequest[] = [];
  failNext: { match: RegExp; status: number; message: string } | undefined;
  private n = 0;

  transport: EngineTransport = async (req) => {
    this.requests.push(structuredClone(req));
    if (this.failNext && this.failNext.match.test(`${req.method} ${req.path}`)) {
      const f = this.failNext;
      this.failNext = undefined;
      return json(f.status, { message: f.message });
    }
    const p = req.path;
    let m: RegExpMatchArray | null;
    if (p === '/version') return json(200, { Version: '27.0.0', Arch: 'arm64' });
    if ((m = p.match(/^\/images\/(.+)\/json$/)))
      return json(this.images.has(decodeURI(m[1]!)) ? 200 : 404, { message: 'no such image' });
    if (p === '/images/create') {
      this.images.add(`${req.query?.['fromImage']}:${req.query?.['tag']}`);
      return { status: 200, body: '{"status":"pulled"}\n' };
    }
    if (req.method === 'GET' && (m = p.match(/^\/networks\/([^/]+)$/)))
      return json(this.networks.has(decodeURIComponent(m[1]!)) ? 200 : 404, {
        message: 'no such network',
      });
    if (p === '/networks/create') {
      this.networks.set((req.body as { Name: string }).Name, req.body);
      return json(201, { Id: 'net1' });
    }
    if (p === '/volumes/create') {
      const b = req.body as { Name: string; Labels: Record<string, string> };
      this.volumes.set(b.Name, b.Labels);
      return json(201, { Name: b.Name });
    }
    if (p === '/volumes')
      return json(200, {
        Volumes: [...this.volumes]
          .map(([Name, Labels]) => ({ Name, Labels }))
          .filter((v) => matches(v.Labels, req.query?.['filters'])),
      });
    if ((m = p.match(/^\/volumes\/(.+)$/)) && req.method === 'DELETE') {
      this.volumes.delete(decodeURIComponent(m[1]!));
      return { status: 204, body: '' };
    }
    if (p === '/containers/create') {
      const id = `c${++this.n}`.padEnd(12, '0');
      this.containers.set(id, {
        id,
        name: String(req.query?.['name']),
        body: structuredClone(req.body as CreateContainerBody),
        running: false,
        logs: '',
      });
      return json(201, { Id: id });
    }
    if (p === '/containers/json')
      return json(
        200,
        [...this.containers.values()]
          .filter((c) => matches(c.body.Labels, req.query?.['filters']))
          .map((c) => ({
            Id: c.id,
            Labels: c.body.Labels,
            State: c.running ? 'running' : 'exited',
          })),
      );
    if ((m = p.match(/^\/containers\/([^/]+)\/(start|stop|json|logs)$/))) {
      const c = this.containers.get(m[1]!);
      if (!c) return json(404, { message: `No such container: ${m[1]}` });
      switch (m[2]) {
        case 'start':
          c.running = true;
          return { status: 204, body: '' };
        case 'stop':
          c.running = false;
          return { status: 204, body: '' };
        case 'json':
          return json(200, {
            Id: c.id,
            State: {
              Status: c.running ? 'running' : 'exited',
              Running: c.running,
              ExitCode: c.exitCode ?? 0,
            },
          });
        case 'logs':
          return { status: 200, body: c.logs };
      }
    }
    if ((m = p.match(/^\/containers\/([^/]+)$/)) && req.method === 'DELETE') {
      if (!this.containers.delete(m[1]!)) return json(404, { message: 'No such container' });
      return { status: 204, body: '' };
    }
    return json(500, { message: `unhandled ${req.method} ${p}` });
  };
}

const json = (status: number, body: unknown): EngineResponse => ({
  status,
  body: JSON.stringify(body),
});

function matches(labels: Record<string, string> | null | undefined, filters: unknown): boolean {
  const want = (JSON.parse(String(filters ?? '{}')) as { label?: string[] }).label ?? [];
  return want.every((w) => {
    const [k, v] = w.split('=');
    return labels?.[k!] === v;
  });
}

export type { EngineTransport };
