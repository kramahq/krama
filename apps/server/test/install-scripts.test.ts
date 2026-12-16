import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi, createKrama, loadConfig, type Krama } from '../src/index.js';

let krama: Krama;
let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'krama-install-route-'));
  krama = await createKrama({ home, packs: [], definitions: [] });
});
afterAll(async () => krama.close?.());

const build = (extra: string[]) =>
  buildApi({
    krama,
    config: loadConfig({
      argv: ['--home', home, '--token', 'install-test-token-0123456789', '--port', '0', ...extra],
      env: {},
    }),
  });

describe('the runner installers', () => {
  it('are served with the public address filled in, without a sign-in', async () => {
    const app = await build([
      '--public-url',
      'https://krama.example.com',
      '--runner-release-url',
      'https://dl.example.com/runner',
    ]);
    const sh = await app.inject({ method: 'GET', url: '/install.sh' });
    expect(sh.statusCode).toBe(200);
    expect(sh.headers['content-type']).toContain('text/x-shellscript');
    expect(sh.headers['cache-control']).toBe('no-cache');
    expect(sh.body).toContain('KRAMA_SERVER="https://krama.example.com"');
    expect(sh.body).toContain('https://dl.example.com/runner');
    expect(sh.body).not.toContain('install-test-token');
    const ps = await app.inject({ method: 'GET', url: '/install.ps1' });
    expect(ps.statusCode).toBe(200);
    expect(ps.body).toContain("$server  = 'https://krama.example.com'");
    await app.close();
  });

  it('ignore the Host header: the address is the configured one', async () => {
    const app = await build([
      '--host',
      '0.0.0.0',
      '--allow-remote',
      '--public-url',
      'https://krama.example.com',
    ]);
    const sh = await app.inject({
      method: 'GET',
      url: '/install.sh',
      headers: { host: 'evil.example.net', 'x-forwarded-host': 'evil.example.net' },
    });
    expect(sh.body).toContain('https://krama.example.com');
    expect(sh.statusCode).toBe(200);
    expect(sh.body).not.toContain('evil.example.net');
    await app.close();
  });

  it('are not offered when the server does not know its public address', async () => {
    const app = await build([]);
    expect((await app.inject({ method: 'GET', url: '/install.sh' })).statusCode).toBe(404);
    await app.close();
  });
});
