import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkServer, memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkedRunner, RunnerError, stageInputs, type FetchArtifact } from '../src/index.js';
import { fakeBackend } from './fixtures/agent.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama inputs '));
  dirs.push(d);
  return d;
};
const open: { runner: LinkedRunner; server: LinkServer }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.runner.shutdown();
    o.server.close();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const input = (artifactId: string, name: string, text: string) => ({
  artifactId,
  name,
  mediaType: 'text/plain',
  size: Buffer.byteLength(text),
  sha256: sha(text),
});
const BRIEF = 'the quarterly brief';
const DATA = 'x,y\n1,2\n';
const files = [input('art_1', 'brief.txt', BRIEF), input('art_2', 'data (2).csv', DATA)];
const contents: Record<string, string> = { art_1: BRIEF, art_2: DATA };

/** Serves the bytes in 4-byte pieces and counts what was asked for. */
const source =
  (served: string[] = [], texts: Record<string, string> = contents): FetchArtifact =>
  async (id) => {
    served.push(id);
    const bytes = Buffer.from(texts[id] ?? '');
    return (async function* () {
      for (let i = 0; i < bytes.length; i += 4) yield bytes.subarray(i, i + 4);
    })();
  };

describe('placing the files a run was given in its workspace', () => {
  it('writes each file read-only under inputs/ and a manifest of them', async () => {
    const dir = tmp();
    await stageInputs({ dir, files, fetch: source() });
    expect(readFileSync(join(dir, 'inputs', 'brief.txt'), 'utf8')).toBe(BRIEF);
    expect(readFileSync(join(dir, 'inputs', 'data (2).csv'), 'utf8')).toBe(DATA);
    expect(() => writeFileSync(join(dir, 'inputs', 'brief.txt'), 'x')).toThrow();
    expect(JSON.parse(readFileSync(join(dir, 'inputs', 'manifest.json'), 'utf8'))).toEqual({
      attachments: files.map((f) => ({
        id: f.artifactId,
        name: f.name,
        mediaType: f.mediaType,
        size: f.size,
        sha256: f.sha256,
        path: `inputs/${f.name}`,
      })),
    });
    expect(readdirSync(join(dir, 'inputs')).sort()).toEqual([
      'brief.txt',
      'data (2).csv',
      'manifest.json',
    ]);
  });

  it('repeats cheaply, and puts back only what is missing', async () => {
    const dir = tmp();
    await stageInputs({ dir, files, fetch: source() });
    const first = join(dir, 'inputs', 'brief.txt');
    const stamp = statSync(first).mtimeMs;
    const served: string[] = [];
    await stageInputs({ dir, files, fetch: source(served) });
    expect(served).toEqual([]);
    expect(statSync(first).mtimeMs).toBe(stamp);

    rmSync(first);
    rmSync(join(dir, 'inputs', 'manifest.json'));
    await stageInputs({ dir, files, fetch: source(served) });
    expect(served).toEqual(['art_1']);
    expect(readFileSync(first, 'utf8')).toBe(BRIEF);
    expect(existsSync(join(dir, 'inputs', 'manifest.json'))).toBe(true);
  });

  it('replaces a copy of the wrong size', async () => {
    const dir = tmp();
    await stageInputs({ dir, files, fetch: source() });
    const first = join(dir, 'inputs', 'brief.txt');
    chmodSync(first, 0o666);
    writeFileSync(first, 'short');
    const served: string[] = [];
    await stageInputs({ dir, files, fetch: source(served) });
    expect(served).toEqual(['art_1']);
    expect(readFileSync(first, 'utf8')).toBe(BRIEF);
  });

  it('keeps nothing of a file whose bytes are not what the spawn said', async () => {
    const dir = tmp();
    const wrong = source([], { ...contents, art_1: 'THE QUARTERLY BRIEF' });
    await expect(stageInputs({ dir, files, fetch: wrong })).rejects.toMatchObject({
      code: 'digest_mismatch',
    });
    const longer = source([], { ...contents, art_1: `${BRIEF}!` });
    await expect(stageInputs({ dir, files, fetch: longer })).rejects.toMatchObject({
      code: 'digest_mismatch',
    });
    const shorter = source([], { ...contents, art_1: 'the quarterly' });
    await expect(stageInputs({ dir, files, fetch: shorter })).rejects.toMatchObject({
      code: 'digest_mismatch',
    });
    expect(readdirSync(join(dir, 'inputs'))).toEqual([]);
  });

  it('refuses a name that is not one safe path segment on this machine', async () => {
    for (const [name, platform] of [
      ['../x', 'linux'],
      ['a/b', 'linux'],
      ['a\\b', 'linux'],
      ['manifest.json', 'linux'],
      ['Manifest.JSON', 'linux'],
      ['..', 'linux'],
      ['CON', 'win32'],
      ['a:stream', 'win32'],
    ] as const) {
      const dir = tmp();
      await expect(
        stageInputs({ dir, files: [input('art_1', name, BRIEF)], fetch: source(), platform }),
        name,
      ).rejects.toMatchObject({ code: 'invalid_params' });
      expect(existsSync(join(dir, 'inputs', 'x'))).toBe(false);
    }
    await expect(
      stageInputs({
        dir: tmp(),
        files: [input('art_1', 'A.txt', BRIEF), input('art_2', 'a.TXT', DATA)],
        fetch: source(),
        platform: 'win32',
      }),
    ).rejects.toBeInstanceOf(RunnerError);
  });

  it('lets agents of one run start together: each file is fetched once', async () => {
    const dir = tmp();
    const served: string[] = [];
    await Promise.all([1, 2, 3].map(() => stageInputs({ dir, files, fetch: source(served) })));
    expect(served.sort()).toEqual(['art_1', 'art_2']);
  });
});

describe('fetching the files through the link, by reference', () => {
  const setup = async (serve: Record<string, string>) => {
    const dir = tmp();
    const asked: { endpoint: string; path: string; binding: unknown }[] = [];
    const server = new LinkServer({
      handlers: {
        stream: (_s, stream) => {
          void (async () => {
            const open_ = stream.open;
            asked.push({
              endpoint: open_.target.endpoint,
              path: open_.path,
              binding: open_.binding,
            });
            const id = /artifacts\/([^/]+)\/content$/.exec(open_.path)?.[1] ?? '';
            if (!(id in serve)) {
              await stream.respond(404, [['content-type', 'application/json']]);
              await stream.write('{"error":"not found"}');
              return void (await stream.end());
            }
            await stream.respond(200, [['content-type', 'application/octet-stream']]);
            await stream.write(serve[id]!);
            await stream.end();
          })();
        },
      },
    });
    const catalog = new BackendRegistry();
    catalog.register(fakeBackend(), 'user');
    const runner = new LinkedRunner({
      runtime: {
        catalog,
        ids: { next: (p) => `${p}_1` },
        clock: { now: () => new Date() },
        secrets: { resolve: async () => undefined },
        dataDir: dir,
      },
      connect: memoryConnector((t) =>
        server.accept(t, { orgId: 'org_local', runnerId: 'rnr_t', kind: 'inprocess' }),
      ),
      runner: { id: 'rnr_t', kind: 'inprocess', version: '0.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 1, runningAgents: 0 },
      },
    });
    open.push({ runner, server });
    await runner.start();
    return { runner, asked, dir };
  };
  const binding = { runId: 'run_1', agentInstanceId: 'agt_1' };

  it('asks the artifacts endpoint, as the agent it will start, and writes the shared workspace', async () => {
    const { runner, asked } = await setup(contents);
    await runner.core.stageInputs(binding, {
      workspaceKey: 'run_1',
      inputs: files,
      endpoints: ['mcp', 'artifacts'],
    });
    const root = join(runner.core.runtime.workspaceRoot, 'runs', 'run_1', 'shared', 'inputs');
    expect(readFileSync(join(root, 'brief.txt'), 'utf8')).toBe(BRIEF);
    expect(readFileSync(join(root, 'data (2).csv'), 'utf8')).toBe(DATA);
    expect(asked).toEqual([
      { endpoint: 'artifacts', path: '/api/v1/artifacts/art_1/content', binding },
      { endpoint: 'artifacts', path: '/api/v1/artifacts/art_2/content', binding },
    ]);
    // Again: nothing more is asked.
    await runner.core.stageInputs(binding, {
      workspaceKey: 'run_1',
      inputs: files,
      endpoints: ['artifacts'],
    });
    expect(asked).toHaveLength(2);
  });

  it('says so when the control plane has no such file, and when the spawn does not grant the endpoint', async () => {
    const { runner, asked } = await setup({});
    await expect(
      runner.core.stageInputs(binding, {
        workspaceKey: 'run_1',
        inputs: files,
        endpoints: ['artifacts'],
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      runner.core.stageInputs(binding, {
        workspaceKey: 'run_1',
        inputs: files,
        endpoints: ['mcp'],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      runner.core.stageInputs(binding, {
        workspaceKey: '../x',
        inputs: files,
        endpoints: ['artifacts'],
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' });
    expect(asked).toHaveLength(1);
  });
});
