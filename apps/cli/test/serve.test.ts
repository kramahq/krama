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
