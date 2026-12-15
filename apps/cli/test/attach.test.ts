import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_DEFINITIONS, DEMO_PACK, serve, type RunningServer } from '@kramahq/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cli } from './helpers.js';

let home: string;
let files: string;
let server: RunningServer;
let conn: string[];
const env = {};

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
// A tiny but real PNG (1x1), so the upload carries bytes that are not text.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-cli-attach-'));
  files = mkdtempSync(join(tmpdir(), 'krama-cli-files-'));
  writeFileSync(join(files, 'notes.txt'), 'meeting notes\nsecond line\n');
  writeFileSync(join(files, 'pixel.png'), PNG);
  writeFileSync(join(files, 'empty.txt'), '');
  // A run starts its orchestrator at once; every backend here exits immediately, so nothing real is ever called.
  server = await serve({
    argv: ['--home', home, '--port', '0'],
    env: {},
    krama: {
      packs: [DEMO_PACK],
      definitions: DEMO_DEFINITIONS,
      resolveCommand: () => ({ command: process.execPath, args: ['-e', 'process.exit(1)'] }),
    },
    onError: () => undefined,
  });
  conn = ['--url', server.url, '--home', home];
}, 60_000);

afterAll(async () => {
  await server?.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(files, { recursive: true, force: true });
});

describe('krama run --attach', () => {
  it('uploads each file, prints its name and size, and starts the run with the ids', async () => {
    const r = await cli(
      [
        'run',
        'pack_demo',
        '--input',
        'summarise these',
        '--attach',
        join(files, 'notes.txt'),
        '--attach',
        join(files, 'pixel.png'),
        '--json',
        ...conn,
      ],
      { env },
    );
    expect(r.err).toContain('Uploaded notes.txt (26 B)');
    expect(r.err).toContain(`Uploaded pixel.png (${PNG.length} B)`);
    expect(r.code, r.err).toBe(0);
    const run = JSON.parse(r.out) as { id: string; input: { attachments: string[] } };
    expect(run.input.attachments).toHaveLength(2);

    // What the server holds is what was on disk, with its name and the label from the extension.
    const token = readFileSync(join(home, 'token'), 'utf8').trim();
    const get = (path: string) =>
      fetch(`${server.url}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
    const [text, png] = await Promise.all(
      run.input.attachments.map(async (id) => ({
        meta: (await (await get(`/artifacts/${id}`)).json()) as Record<string, unknown>,
        bytes: Buffer.from(await (await get(`/artifacts/${id}/content`)).arrayBuffer()),
      })),
    );
    expect(text!.meta).toMatchObject({ name: 'notes.txt', mediaType: 'text/plain', size: 26 });
    expect(sha(text!.bytes)).toBe(sha('meeting notes\nsecond line\n'));
    expect(png!.meta).toMatchObject({ name: 'pixel.png', mediaType: 'image/png' });
    expect(sha(png!.bytes)).toBe(sha(PNG));
    // The run began: its files were put in its workspace before any agent could ask for them.
    const inputs = join(server.krama.workspaceRoot, 'runs', run.id, 'shared', 'inputs');
    await waitFor(() => existsSync(join(inputs, 'manifest.json')));
    expect(readFileSync(join(inputs, 'notes.txt'), 'utf8')).toBe('meeting notes\nsecond line\n');

    const shown = await cli(['runs', 'show', run.id, ...conn], { env });
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/Attachments:\n\s*NAME\s+SIZE\s+TYPE\s+ID/);
    expect(shown.out).toMatch(/notes\.txt\s+26 B\s+text\/plain\s+art_/);
    expect(shown.out).toMatch(/pixel\.png\s+\d+ B\s+image\/png\s+art_/);
  });

  it('prints the upload lines in plain mode too, then the run', async () => {
    const r = await cli(['run', 'pack_demo', '--attach', join(files, 'notes.txt'), ...conn], {
      env,
    });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^Uploaded notes\.txt \(26 B\)\nRun run_\w+ \w+\n$/);
  });

  it('is a usage error, before anything is uploaded, when a file is missing, a directory or empty', async () => {
    const uploads: string[] = [];
    const watching = async (input: RequestInfo | URL, init?: RequestInit) => {
      uploads.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return fetch(input, init);
    };
    for (const [bad, message] of [
      [join(files, 'nope.txt'), 'no such file'],
      [files, 'not a file'],
      [join(files, 'empty.txt'), 'is empty'],
    ] as const) {
      const r = await cli(
        ['run', 'pack_demo', '--attach', join(files, 'notes.txt'), '--attach', bad, ...conn],
        { env, fetch: watching as typeof fetch },
      );
      expect(r.code, bad).toBe(2);
      expect(r.err).toContain(message);
      expect(r.err).toContain('krama run <pack>');
    }
    expect(uploads).toEqual([]); // not even the good first file
  });

  it('shows --attach in the help', async () => {
    const r = await cli(['run', '--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('--attach <file>');
    expect(r.out).toContain('--attach <value> (repeatable)');
  });
});

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
}
