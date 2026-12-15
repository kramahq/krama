import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli } from './helpers.js';

const fakeServer = (databaseUrl?: string) => {
  const seen: { argv?: readonly string[] | undefined } = {};
  let closed = 0;
  return {
    seen,
    closed: () => closed,
    serve: (async (input: { argv?: readonly string[] }) => {
      seen.argv = input.argv;
      return {
        url: 'http://127.0.0.1:4747',
        config: { home: '/h', tokenGenerated: false, ...(databaseUrl ? { databaseUrl } : {}) },
        close: async () => void closed++,
      };
    }) as never,
  };
};

describe('krama serve', () => {
  it('passes every flag through unchanged, prints where it runs and closes on stop', async () => {
    const s = fakeServer();
    const r = await cli(['serve', '--home', '/h', '--port', '0', '--allow-remote'], {
      serve: s.serve,
      untilStopped: async () => undefined,
    });
    expect(r.code).toBe(0);
    expect(s.seen.argv).toEqual(['--home', '/h', '--port', '0', '--allow-remote']);
    expect(r.out).toContain('http://127.0.0.1:4747');
    expect(r.out).toContain('Home: /h');
    expect(r.out).not.toContain('Database');
    expect(s.closed()).toBe(1);
  });
  it('shows only the database host, never the password', async () => {
    const s = fakeServer('postgres://user:hunter2@db.example:5432/krama');
    const r = await cli(['serve'], { serve: s.serve, untilStopped: async () => undefined });
    expect(r.out).toContain('Database: Postgres at db.example:5432');
    expect(r.out + r.err).not.toContain('hunter2');
  });
  it('exits 2 on a bad server flag', async () => {
    const r = await cli(['serve', '--nonsense']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('nonsense');
  });
  it('has help', async () => {
    const r = await cli(['serve', '--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('--database-url');
  });
});

describe('krama serve: where to open the app', () => {
  const TOKEN = 'cli-test-token-0123456789abcdef';
  const server = (o: { host?: string; uiServed?: boolean; printLink?: boolean }) =>
    (async () => ({
      url: `http://${o.host ?? '127.0.0.1'}:4747`,
      uiServed: o.uiServed ?? true,
      config: {
        home: '/h',
        host: o.host ?? '127.0.0.1',
        token: TOKEN,
        tokenGenerated: false,
        printLink: o.printLink ?? false,
        uiDir: '/x/ui/dist',
      },
      close: async () => undefined,
    })) as never;
  const run = (s: never, io: { isTTY?: boolean } = {}) =>
    cli(['serve'], { serve: s, untilStopped: async () => undefined, ...io });

  it('prints the sign-in link with the token on a terminal', async () => {
    const r = await run(server({}), { isTTY: true });
    expect(r.out).toContain(`Open http://127.0.0.1:4747/#token=${TOKEN}`);
  });

  it('prints the link when asked even though the output is not a terminal', async () => {
    const r = await run(server({ printLink: true }), { isTTY: false });
    expect(r.out).toContain(`#token=${TOKEN}`);
  });

  it('keeps the token out of the output when it is not a terminal', async () => {
    const r = await run(server({}), { isTTY: false });
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(r.out).toContain('Open http://127.0.0.1:4747/');
    expect(r.out).toContain(join('/h', 'token'));
  });

  it('never prints the token on a non-loopback host', async () => {
    const r = await run(server({ host: '10.0.0.5', printLink: true }), { isTTY: true });
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(r.out).toContain('http://10.0.0.5:4747/');
  });

  it('says how to build the app when it was not found', async () => {
    const r = await run(server({ uiServed: false }), { isTTY: true });
    expect(r.out).toContain('pnpm -F @kramahq/ui build');
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it('hands the default web app folder to the server, and documents the flags', async () => {
    let seen: unknown;
    const s = (async (i: unknown) => {
      seen = i;
      return {
        url: 'http://127.0.0.1:4747',
        uiServed: true,
        config: { home: '/h', host: '127.0.0.1', token: TOKEN, printLink: false },
        close: async () => undefined,
      };
    }) as never;
    await cli(['serve'], { serve: s, untilStopped: async () => undefined, uiDir: '/x/ui/dist' });
    expect(seen).toMatchObject({ defaultUiDir: '/x/ui/dist' });
    const h = await cli(['serve', '--help']);
    for (const f of ['--ui-dir', '--no-ui', '--print-link', 'KRAMA_UI_DIR', 'KRAMA_UI=0'])
      expect(h.out).toContain(f);
  });
});
