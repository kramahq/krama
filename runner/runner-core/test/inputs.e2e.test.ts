/**
 * A real agent process, started the way a runner starts it: the files of a run are in its workspace before it starts,
 * and a download link in a tool result works from where the agent runs. It starts processes, so it is opt-in:
 *
 *   KRAMA_SLOW_TESTS=1 pnpm -F @kramahq/runner-core exec vitest run test/inputs.e2e.test.ts
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { InProcessUpstream, RunnerCore, json, type EndpointRequest } from '../src/index.js';
import { definition, fakeBackend } from './fixtures/agent.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url));
const enabled = process.env.KRAMA_SLOW_TESTS === '1';
const BRIEF = 'the quarterly brief';
const dirs: string[] = [];
const cores: RunnerCore[] = [];
afterEach(async () => {
  for (const c of cores.splice(0)) await c.shutdown();
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a child that has just stopped may still hold it on Windows */
    }
  }
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'krama inputs e2e '));
  dirs.push(dir);
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const asked: EndpointRequest[] = [];
  const bytes = new TextEncoder().encode(BRIEF);
  const upstream = new InProcessUpstream({
    endpoints: {
      artifacts: async (r) => {
        asked.push(r);
        return {
          status: 200,
          headers: [['content-type', 'application/octet-stream']],
          body: (async function* () {
            yield bytes;
          })(),
        };
      },
      // A tool result as the server writes it: the link names the agent's own stand-in, not an address.
      mcp: async () =>
        json(200, {
          result: {
            url: 'krama-standin://endpoint/artifacts/api/v1/artifacts/art_1/content?ticket=tk_1',
          },
        }),
    },
  });
  const core = new RunnerCore({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_000001` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: dir,
      resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      restart: { max: 0, backoffMs: 5 },
      health: { intervalMs: 0, timeoutMs: 1000, maxFailures: 3 },
      stopGraceMs: 1500,
    },
    upstream,
  });
  cores.push(core);
  return { core, asked };
}

describe.skipIf(!enabled)('files of a run, with a real agent process', () => {
  it('places the files before the agent starts, and hands it a link that works on its own machine', async () => {
    const { core, asked } = rig();
    const agent = await core.spawn({
      runId: 'run_1',
      spec: {
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_1' },
        overrides: {},
        mcp: { krama: { type: 'http', url: 'krama-standin://endpoint/mcp/mcp' } },
      },
      endpoints: ['mcp', 'artifacts'],
      inputs: [
        {
          artifactId: 'art_1',
          name: 'brief.txt',
          mediaType: 'text/plain',
          size: BRIEF.length,
          sha256: createHash('sha256').update(BRIEF).digest('hex'),
        },
      ],
    });
    const shared = agent.workspace!.path;
    expect(readFileSync(join(shared, 'inputs', 'brief.txt'), 'utf8')).toBe(BRIEF);
    expect(existsSync(join(shared, 'inputs', 'manifest.json'))).toBe(true);
    expect(asked[0]!.binding).toEqual({ runId: 'run_1', agentInstanceId: agent.id });

    // The agent calls a tool; the link in the answer is its stand-in's address.
    const answer = (await (await fetch(`${agent.url}/debug/mcp`)).json()) as { body: string };
    const url = (JSON.parse(answer.body) as { result: { url: string } }).result.url;
    expect(url).toBe(`${agent.standIn}/api/v1/artifacts/art_1/content?ticket=tk_1`);
    const res = await fetch(url);
    expect(await res.text()).toBe(BRIEF);
    expect(asked.at(-1)!.path).toBe('/api/v1/artifacts/art_1/content?ticket=tk_1');
  });
});
