import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type RunningServer } from '@kramahq/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cli } from './helpers.js';

let home: string;
let server: RunningServer;
let conn: string[];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-cli-'));
  // The official packs come from the network; a fresh server here is offline.
  server = await serve({
    argv: ['--home', home, '--port', '0'],
    env: { KRAMA_OFFICIAL_SOURCE: 'off' },
  });
  // No --token: the CLI has to find <home>/token the way a person would.
  conn = ['--url', server.url, '--home', home];
}, 60_000);

afterAll(async () => {
  await server?.close();
  // Windows holds the files until the database is closed, so remove the folder last.
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the CLI against a real server', () => {
  const env = {};
  it('status', async () => {
    const r = await cli(['status', ...conn], { env });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Server:\s+ok/);
    expect(r.out).toMatch(/Active runs:\s+0/);
    expect(r.out).toMatch(/Pending decisions:\s+0/);
  });
  it('packs, runs and inbox are empty on a fresh server', async () => {
    expect((await cli(['packs', ...conn], { env })).out).toBe('No packs installed.\n');
    expect((await cli(['runs', ...conn], { env })).out).toBe('No runs.\n');
    expect((await cli(['inbox', ...conn], { env })).out).toBe('Nothing is waiting for you.\n');
    const json = await cli(['runs', '--json', ...conn], { env });
    expect(JSON.parse(json.out).items).toEqual([]);
  });
  it('rejects a wrong token with exit 1', async () => {
    const r = await cli(['packs', '--url', server.url, '--token', 'wrong-token-0123456789'], {
      env,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('rejected the access token');
  });
  it('reports a missing run with exit 1', async () => {
    const r = await cli(['runs', 'show', 'run_missing', ...conn], { env });
    expect(r.code).toBe(1);
    expect(r.err.trim().split('\n')).toHaveLength(1);
  });
});
