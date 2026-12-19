import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildBundle, readTar, sealRecord, writeTar } from '@kramahq/server';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/index.js';

type AuditRecord = ReturnType<typeof sealRecord>;

const dir = mkdtempSync(join(tmpdir(), 'krama-audit-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bundle = async () => {
  const records: AuditRecord[] = [];
  for (let i = 0; i < 3; i++)
    records.push(
      sealRecord(
        {
          chain: 'run:run_cli',
          runId: 'run_cli',
          actor: { type: 'agent', id: 'agt_1' },
          kind: 'tool.call',
          source: 'mcp',
          payload: { i },
        },
        `2026-12-19T00:00:0${i}.000Z`,
        `aud_${i}`,
        records.at(-1),
      ),
    );
  const last = records.at(-1)!;
  return buildBundle({
    kind: 'run',
    chain: 'run:run_cli',
    runId: 'run_cli',
    records,
    blobs: new Map(),
    seal: { seq: last.seq, hash: last.hash, at: last.at },
    exportedAt: '2026-12-19T00:00:00.000Z',
    versions: { api: '1' },
  }).bytes;
};

const cli = async (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join(''), err: err.join('') };
};

describe('krama audit verify', () => {
  it('says a whole bundle is whole and exits 0', async () => {
    const file = join(dir, 'ok.tar.gz');
    writeFileSync(file, await bundle());
    const r = await cli(['audit', 'verify', file]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('OK: the transcript of run_cli is whole');
    const json = await cli(['audit', 'verify', file, '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, kind: 'run', runId: 'run_cli' });
  });

  it('names the record where a changed bundle breaks and exits 1', async () => {
    const entries = readTar(gunzipSync(await bundle()));
    const f = entries.find((e) => e.name === 'transcript.ndjson')!;
    f.bytes = new TextEncoder().encode(new TextDecoder().decode(f.bytes).replace('"i":1', '"i":7'));
    const file = join(dir, 'bad.tar.gz');
    writeFileSync(file, gzipSync(writeTar(entries)));
    const r = await cli(['audit', 'verify', file]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('fails at record 2 (hash mismatch)');
  });

  it('exits 2 without a file it can read', async () => {
    expect((await cli(['audit', 'verify'])).code).toBe(2);
    expect((await cli(['audit', 'verify', join(dir, 'none')])).code).toBe(2);
    expect((await cli(['audit', 'nope'])).code).toBe(2);
  });
});
