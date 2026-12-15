import { RunnerLink, StreamAbortedError, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RunnerHub,
  serveRunArtifacts,
  type HubEndpointRequest,
  type RunArtifact,
} from '../src/index.js';

const links: RunnerLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});

/** 2.5 MiB of a repeating pattern: more than two read pieces. */
const BIG = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => i % 251);
const stored: Record<string, Uint8Array> = {
  art_brief: new TextEncoder().encode('the brief'),
  art_big: BIG,
  art_other_run: new TextEncoder().encode('not yours'),
};
const attached: Record<string, string[]> = {
  run_1: ['art_brief', 'art_big'],
  run_2: ['art_other_run'],
};

async function setup() {
  const reads: { id: string; start: number; end: number }[] = [];
  const ticketed: HubEndpointRequest[] = [];
  const hub = new RunnerHub({
    endpoints: {
      artifacts: serveRunArtifacts({
        open: async (runId, id): Promise<RunArtifact | undefined> => {
          const bytes = stored[id];
          if (!bytes || !attached[runId]?.includes(id)) return undefined;
          return {
            size: bytes.length,
            read: async ({ start, end }) => {
              reads.push({ id, start, end });
              return bytes.subarray(start, end + 1);
            },
          };
        },
        ticketed: async (req) => {
          ticketed.push(req);
          return { status: 200, headers: [], body: null };
        },
      }),
    },
  });
  const link = new RunnerLink({
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_local', runnerId: 'rnr_a', kind: 'client' }),
    ),
    runner: { id: 'rnr_a', kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    features: ['spawn.inputs'],
  });
  links.push(link);
  await link.start();
  hub.bind({
    agentInstanceId: 'agt_A1',
    runnerId: 'rnr_a',
    orgId: 'org_local',
    runId: 'run_1',
    endpoints: ['artifacts'],
    digest: `sha256:${'a'.repeat(64)}`,
    secretRefs: [],
    credentials: {},
  });
  let n = 0;
  const get = async (path: string, runId = 'run_1') => {
    const s = link.openStream({
      target: { kind: 'endpoint', endpoint: 'artifacts' },
      binding: { runId, agentInstanceId: 'agt_A1' } as never,
      method: 'GET',
      path,
      headers: [],
      requestId: `req-${++n}-xxxxxxxx`,
      replay: 'idempotent',
      noBody: true,
    });
    const res = await s.response;
    return { status: res.status, bytes: new Uint8Array(await res.body.bytes()) };
  };
  return { hub, get, reads, ticketed };
}

describe('the artifacts endpoint for agents on other machines', () => {
  it('lets a runner fetch what its run was given, in pieces, by the binding alone', async () => {
    const { get, reads } = await setup();
    const small = await get('/api/v1/artifacts/art_brief/content');
    expect(small.status).toBe(200);
    expect(new TextDecoder().decode(small.bytes)).toBe('the brief');
    const big = await get('/api/v1/artifacts/art_big/content');
    expect(big.status).toBe(200);
    expect(big.bytes.length).toBe(BIG.length);
    expect(Buffer.from(big.bytes).equals(Buffer.from(BIG))).toBe(true);
    expect(reads.filter((r) => r.id === 'art_big').map((r) => r.end - r.start + 1)).toEqual([
      1024 * 1024,
      1024 * 1024,
      BIG.length - 2 * 1024 * 1024,
    ]);
  });

  it('serves nothing the run was not given, and no other path', async () => {
    const { get } = await setup();
    expect((await get('/api/v1/artifacts/art_other_run/content')).status).toBe(404);
    expect((await get('/api/v1/artifacts/art_missing/content')).status).toBe(404);
    // The binding must be this runner's own agent for this run before anything is looked at.
    const e = await get('/api/v1/artifacts/art_brief/content', 'run_2').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StreamAbortedError);
  });

  it('hands a request with a ticket to the HTTP API, which checks it', async () => {
    const { get, ticketed } = await setup();
    const res = await get('/api/v1/artifacts/art_brief/content?ticket=tk_abc');
    expect(res.status).toBe(200);
    expect(ticketed.map((t) => t.path)).toEqual([
      '/api/v1/artifacts/art_brief/content?ticket=tk_abc',
    ]);
  });

  it('turns the file feature on for a runner that offers it, and for nothing else', async () => {
    const { hub } = await setup();
    expect(hub.supports('rnr_a', 'spawn.inputs')).toBe(true);
    expect(hub.supports('rnr_a', 'other.feature')).toBe(false);
    expect(hub.supports('rnr_missing', 'spawn.inputs')).toBe(false);
  });
});
