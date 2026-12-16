import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessLines,
  buildApi,
  createKrama,
  loadConfig,
  resolveUnder,
  type Krama,
} from '../src/index.js';

const TOKEN = 'ui-test-token-0123456789abcdef';
const HTML = '<!doctype html><title>Krama</title><div id="root"></div>';
const HTML_ACCEPT = { accept: 'text/html,application/xhtml+xml' };

let root: string;
let ui: string;
let krama: Krama;
let withUi: FastifyInstance;
let without: FastifyInstance;
let emptyDir: FastifyInstance;

const build = async (extra: string[], env: NodeJS.ProcessEnv = {}) =>
  buildApi({
    krama,
    config: loadConfig({
      argv: ['--home', join(root, 'home'), '--token', TOKEN, '--port', '0', ...extra],
      env,
    }),
  });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'krama-ui-'));
  ui = join(root, 'dist');
  mkdirSync(join(ui, 'assets'), { recursive: true });
  mkdirSync(join(root, 'empty'));
  mkdirSync(join(root, 'home'));
  writeFileSync(join(ui, 'index.html'), HTML);
  writeFileSync(join(ui, 'assets', 'app-abc123.js'), 'console.log(1)');
  writeFileSync(join(ui, 'assets', 'app-abc123.css'), 'body{}');
  writeFileSync(join(ui, 'robots.txt'), 'User-agent: *');
  writeFileSync(join(ui, 'artifact-frame.html'), '<!doctype html>');
  writeFileSync(join(ui, '.secret'), 'nope');
  writeFileSync(join(root, 'outside.txt'), 'outside the app folder');
  krama = await createKrama({ home: join(root, 'home'), packs: [], definitions: [] });
  withUi = await build(['--ui-dir', ui]);
  without = await build(['--no-ui']);
  emptyDir = await build(['--ui-dir', join(root, 'empty')]);
  await Promise.all([withUi.ready(), without.ready(), emptyDir.ready()]);
}, 60_000);

afterAll(async () => {
  await Promise.all([withUi?.close(), without?.close(), emptyDir?.close()]);
  await krama?.close();
  rmSync(root, { recursive: true, force: true });
});

const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers });

describe('web app on the server', () => {
  it('serves a file with its type and a year-long immutable cache under assets/', async () => {
    const js = await get(withUi, '/assets/app-abc123.js');
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.body).toBe('console.log(1)');
    const css = await get(withUi, '/assets/app-abc123.css');
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    const txt = await get(withUi, '/robots.txt');
    expect(txt.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(txt.headers['cache-control']).toBe('no-cache');
  });

  it('serves index.html at / and /index.html, never cached, with security headers', async () => {
    for (const url of ['/', '/index.html']) {
      const r = await get(withUi, url);
      expect(r.statusCode).toBe(200);
      expect(r.body).toBe(HTML);
      expect(r.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(r.headers['cache-control']).toBe('no-cache');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['x-frame-options']).toBe('DENY');
      const csp = String(r.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).toContain("frame-ancestors 'none'");
    }
  });

  it('serves the preview frame sandboxed by its own headers, with no network', async () => {
    const r = await get(withUi, '/artifact-frame.html');
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    const csp = String(r.headers['content-security-policy']);
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('connect-src');
    expect(csp).toContain("frame-ancestors 'self'");
    // The app itself may frame only this origin, and nobody may frame the app.
    const app = String((await get(withUi, '/')).headers['content-security-policy']);
    expect(app).toContain("frame-src 'self'");
    expect(app).toContain("frame-ancestors 'none'");
  });

  it('needs no token for the files', async () => {
    expect((await get(withUi, '/assets/app-abc123.js')).statusCode).toBe(200);
    expect((await get(withUi, '/')).statusCode).toBe(200);
  });

  it('gives a deep link the app, but only to a request that accepts html', async () => {
    const deep = await get(withUi, '/runs/abc?tab=x', HTML_ACCEPT);
    expect(deep.statusCode).toBe(200);
    expect(deep.body).toBe(HTML);
    expect(deep.headers['content-type']).toBe('text/html; charset=utf-8');
    expect((await get(withUi, '/runs/abc', { accept: 'application/json' })).statusCode).toBe(404);
    // A missing built file is a 404, not the app dressed up as JavaScript.
    expect((await get(withUi, '/assets/gone.js', HTML_ACCEPT)).statusCode).toBe(404);
  });

  it('keeps the JSON 404 for unknown API paths and the API itself working', async () => {
    for (const url of ['/api/unknown', '/api/v1/unknown', '/api']) {
      const r = await get(withUi, url, HTML_ACCEPT);
      expect(r.statusCode).toBe(404);
      expect(r.headers['content-type']).toContain('application/problem+json');
    }
    const cap = await get(withUi, '/api/v1/capabilities');
    expect(cap.statusCode).toBe(200);
    expect(cap.headers['content-security-policy']).toBeUndefined();
    expect((await withUi.inject({ method: 'POST', url: '/nope' })).statusCode).toBe(404);
  });

  it('answers HEAD with the headers and no body', async () => {
    const r = await withUi.inject({ method: 'HEAD', url: '/assets/app-abc123.js' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('');
    expect(r.headers['content-length']).toBe('14');
    expect(r.headers['content-type']).toBe('text/javascript; charset=utf-8');
    const idx = await withUi.inject({ method: 'HEAD', url: '/' });
    expect(idx.statusCode).toBe(200);
    expect(idx.headers['x-frame-options']).toBe('DENY');
  });

  it('refuses every way out of the folder, and dotfiles', async () => {
    const urls = [
      '/../outside.txt',
      '/..%2foutside.txt',
      '/..%2Foutside.txt',
      '/%2e%2e/outside.txt',
      '/%2e%2e%2foutside.txt',
      '/assets/../../outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '/..\\outside.txt',
      '/..%5coutside.txt',
      '/%5Coutside.txt',
      '/assets%5c..%5c..%5coutside.txt',
      '/%00',
      '/robots.txt%00.png',
      '/C:/Windows/win.ini',
      '/C%3A%5CWindows%5Cwin.ini',
      '//etc/passwd',
      '/%2e%2e%5coutside.txt',
      '/.secret',
      '/%2esecret',
      '/%',
    ];
    for (const url of urls) {
      for (const headers of [{}, HTML_ACCEPT]) {
        const r = await get(withUi, url, headers);
        expect(r.body, url).not.toContain('outside the app folder');
        expect(r.body, url).not.toContain('nope');
        // light-my-request tidies some paths (`/../x` becomes `/x`); what is left is a plain missing file, which for a
        // browser is the app and for anything else a 404.
        if (r.statusCode === 200) expect(r.body, url).toBe(HTML);
        else {
          expect([400, 404], url).toContain(r.statusCode);
          // A path Fastify cannot decode (`/%`) is its own 400 before any of our code runs.
          if (r.statusCode === 404)
            expect(r.headers['content-type'], url).toContain('application/problem+json');
        }
      }
    }
  });

  it('refuses untidied traversal paths sent over a real socket', async () => {
    await withUi.listen({ host: '127.0.0.1', port: 0 });
    const port = (withUi.server.address() as AddressInfo).port;
    const raw = (path: string) =>
      new Promise<string>((done, fail) => {
        const sock = connect(port, '127.0.0.1', () =>
          sock.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/html\r\nConnection: close\r\n\r\n`,
          ),
        );
        let data = '';
        sock.on('data', (d) => (data += d));
        sock.on('end', () => done(data));
        sock.on('error', fail);
      });
    for (const p of [
      '/../outside.txt',
      '/assets/../../outside.txt',
      '/..%2foutside.txt',
      '/%2e%2e/outside.txt',
      '/..%5coutside.txt',
    ]) {
      const res = await raw(p);
      expect(res, p).not.toContain('outside the app folder');
      expect(res.split('\r\n')[0], p).toMatch(/ (404|400) /);
    }
  });

  it('resolves only inside the folder', () => {
    expect(resolveUnder(ui, '/assets/app-abc123.js')).toContain('app-abc123.js');
    expect(resolveUnder(ui, '/..%2fx')).toBeUndefined();
    expect(resolveUnder(ui, '/a/../b')).toBeUndefined();
    expect(resolveUnder(ui, 'relative')).toBeUndefined();
  });

  it('behaves as before with no folder, a folder without index.html, or --no-ui', async () => {
    for (const app of [without, emptyDir]) {
      const r = await get(app, '/', HTML_ACCEPT);
      expect(r.statusCode).toBe(404);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.json().title).toBeDefined();
      expect((await get(app, '/runs/abc', HTML_ACCEPT)).statusCode).toBe(404);
    }
    const none = await build([]);
    expect((await get(none, '/')).statusCode).toBe(404);
    await none.close();
  });

  it('is switched off by KRAMA_UI=0 and set by KRAMA_UI_DIR, with the flag first', async () => {
    const off = await build([], { KRAMA_UI_DIR: ui, KRAMA_UI: '0' });
    expect((await get(off, '/')).statusCode).toBe(404);
    const fromEnv = await build([], { KRAMA_UI_DIR: ui });
    expect((await get(fromEnv, '/')).statusCode).toBe(200);
    const flagWins = await build(['--ui-dir', join(root, 'empty')], { KRAMA_UI_DIR: ui });
    expect((await get(flagWins, '/')).statusCode).toBe(404);
    const dflt = loadConfig({
      argv: ['--home', join(root, 'home'), '--token', TOKEN],
      env: {},
      defaultUiDir: ui,
    });
    expect(dflt.uiDir).toBe(ui);
    expect(
      loadConfig({
        argv: ['--home', join(root, 'home'), '--token', TOKEN, '--no-ui'],
        env: {},
        defaultUiDir: ui,
      }).uiDir,
    ).toBeUndefined();
    await Promise.all([off.close(), fromEnv.close(), flagWins.close()]);
  });
});

describe('accessLines', () => {
  const base = {
    url: 'http://127.0.0.1:4747',
    host: '127.0.0.1',
    home: '/h',
    token: TOKEN,
    uiServed: true,
    isTTY: false,
    printLink: false,
  };
  const text = (o: Partial<typeof base>) => accessLines({ ...base, ...o }).join('\n');

  it('puts the token in the link only on a terminal or with --print-link, on loopback', () => {
    expect(text({ isTTY: true })).toBe(`Open http://127.0.0.1:4747/#token=${TOKEN}`);
    expect(text({ printLink: true })).toContain(`#token=${TOKEN}`);
    const plain = text({});
    expect(plain).not.toContain(TOKEN);
    expect(plain).toContain('Open http://127.0.0.1:4747/');
    expect(plain).toContain(join('/h', 'token'));
  });

  it('never prints the token on a non-loopback host, whatever else is set', () => {
    const t = text({ host: '0.0.0.0', url: 'http://0.0.0.0:4747', isTTY: true, printLink: true });
    expect(t).not.toContain(TOKEN);
    expect(t).not.toContain('#token');
    expect(t).toContain(join('/h', 'token'));
  });

  it('says how to build the app when there is none, without the token', () => {
    const t = text({ uiServed: false, isTTY: true });
    expect(t).toContain('pnpm -F @kramahq/ui build');
    expect(t).not.toContain(TOKEN);
  });
});
