import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  AuditWriter,
  INLINE_PAYLOAD_MAX_BYTES,
  SEAL_KIND,
  TranscriptRecorder,
  exportControlBundle,
  exportRunBundle,
  latestSeal,
  readTar,
  verifyBundle,
  verifyBundleAgainst,
  verifyRunTranscript,
  writeTar,
  type AuditRecord,
} from '../src/index.js';
import { InMemoryAuditBlobs, InMemoryAuditLedger } from '../src/testing/index.js';

const agent = { type: 'agent' as const, id: 'agt_1', role: 'worker' };
const meta = { exportedAt: '2026-12-19T10:00:00.000Z', versions: { api: '1.0.0' } };

const setup = async (n = 5) => {
  let t = Date.parse('2026-12-01T00:00:00.000Z');
  const ledger = new InMemoryAuditLedger(() => new Date((t += 1000)));
  const blobs = new InMemoryAuditBlobs();
  const rec = new TranscriptRecorder({ writer: new AuditWriter(ledger, blobs) });
  for (let i = 0; i < n; i++)
    await rec.record({
      runId: 'run_1',
      actor: agent,
      kind: 'tool.call',
      source: 'mcp',
      payload: i === 1 ? { big: 'x'.repeat(INLINE_PAYLOAD_MAX_BYTES + 10) } : { i },
    });
  return { ledger, blobs, rec };
};

/** Rewrites the records file of a bundle, as someone with the file in hand could. */
const rewrite = (
  bytes: Uint8Array,
  change: (records: AuditRecord[], manifest: Record<string, unknown>) => void,
): Uint8Array => {
  const entries = readTar(gunzipSync(bytes));
  const m = JSON.parse(
    new TextDecoder().decode(entries.find((e) => e.name === 'manifest.json')!.bytes),
  );
  const file = entries.find((e) => e.name === m.file)!;
  const records = new TextDecoder()
    .decode(file.bytes)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as AuditRecord);
  change(records, m);
  file.bytes = new TextEncoder().encode(records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  entries.find((e) => e.name === 'manifest.json')!.bytes = new TextEncoder().encode(
    JSON.stringify(m),
  );
  return gzipSync(writeTar(entries));
};

describe('tar', () => {
  it('reads back exactly what it wrote, including empty files and names in folders', () => {
    const entries = [
      { name: 'manifest.json', bytes: new TextEncoder().encode('{}') },
      { name: 'empty', bytes: new Uint8Array() },
      { name: `blobs/${'a'.repeat(64)}`, bytes: new Uint8Array(1500).fill(7) },
    ];
    const back = readTar(writeTar(entries));
    expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    expect(back.map((e) => e.bytes)).toEqual(entries.map((e) => e.bytes));
    expect(() => readTar(writeTar(entries).subarray(0, 700))).toThrow(/cut short/);
  });
});

describe('sealing a run', () => {
  it('writes where the transcript ends to the control chain when the run closes, once per position', async () => {
    const { ledger, rec } = await setup();
    await rec.closeRun('run_1');
    await rec.closeRun('run_1');
    const head = await ledger.head('run:run_1');
    const seals = await ledger.read('control', { kind: SEAL_KIND });
    expect(seals).toHaveLength(1);
    expect(seals[0]).toMatchObject({
      runId: 'run_1',
      payload: { seq: head!.seq, hash: head!.hash },
    });
    expect(await latestSeal(ledger, 'run_1')).toMatchObject({ seq: head!.seq, hash: head!.hash });
    expect(await latestSeal(ledger, 'run_other')).toBeUndefined();
  });

  it('a tail cut off with the stored head moved back fails against the seal', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const head = (await ledger.head('run:run_1'))!;
    expect((await verifyRunTranscript(ledger, 'run_1', blobs)).ok).toBe(true);
    // Remove the last two records and fix up the head, so the chain itself looks whole.
    const kept = (await ledger.read('run:run_1', { afterSeq: head.seq - 3, limit: 1 }))[0]!;
    await ledger.tamper.remove('run:run_1', head.seq);
    await ledger.tamper.remove('run:run_1', head.seq - 1);
    await ledger.tamper.setHead('run:run_1', { seq: kept.seq, hash: kept.hash });
    expect((await ledger.verify('run:run_1')).ok).toBe(true);
    const r = await verifyRunTranscript(ledger, 'run_1', blobs);
    expect(r.ok).toBe(false);
    expect(r.firstBreak).toMatchObject({ seq: head.seq - 1, reason: 'seal_mismatch' });
    expect(r.seal).toMatchObject({ seq: head.seq });
  });
});

describe('run bundles', () => {
  it('an export of a run verifies, with its bodies, manifest and seal', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes, count } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    const r = verifyBundle(bytes);
    expect(r).toMatchObject({ ok: true, kind: 'run', runId: 'run_1', count, anchored: false });
    expect(r.seal?.seq).toBe(count);
    const m = r.bundle!.manifest;
    expect(m).toMatchObject({ file: 'transcript.ndjson', count, blobs: 1, first: { seq: 1 } });
    expect(m.last?.seq).toBe(count);
    expect(m.gaps).toEqual([]);
    // The same export twice is the same bytes.
    expect((await exportRunBundle(ledger, blobs, 'run_1', meta)).bytes).toEqual(bytes);
  });

  it('a changed record fails at that record', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    const changed = rewrite(bytes, (rs) => {
      rs[2]!.payload = { i: 'forged' };
    });
    expect(verifyBundle(changed).firstBreak).toMatchObject({ seq: 3, reason: 'hash_mismatch' });
  });

  it('a removed tail fails where the records stop, even with the manifest fixed up', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    const plain = rewrite(bytes, (rs) => void rs.splice(-2));
    expect(verifyBundle(plain).firstBreak?.reason).toBe('head_mismatch');
    const fixed = rewrite(bytes, (rs, m) => {
      rs.splice(-2);
      m['count'] = rs.length;
      m['last'] = { seq: rs.at(-1)!.seq, hash: rs.at(-1)!.hash };
    });
    const r = verifyBundle(fixed);
    expect(r.ok).toBe(false);
    expect(r.firstBreak?.reason).toBe('seal_mismatch');
    expect(r.firstBreak?.seq).toBe(r.bundle!.records.at(-1)!.seq + 1);
  });

  it('a removed tail with the seal taken out too is not called complete, here or by the server', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    expect(verifyBundle(bytes).complete).toBe(true);
    const cut = rewrite(bytes, (rs, m) => {
      rs.splice(-2);
      m['count'] = rs.length;
      m['last'] = { seq: rs.at(-1)!.seq, hash: rs.at(-1)!.hash };
      delete m['seal'];
      delete m['chainHead'];
    });
    expect(verifyBundle(cut)).toMatchObject({ ok: true, complete: false });
    const r = await verifyBundleAgainst(cut, ledger, async () => true);
    expect(r).toMatchObject({ ok: true, complete: false, anchored: true });
    expect(r.anchor?.detail).toMatch(/its end is missing/);
    expect(await verifyBundleAgainst(bytes, ledger, async () => true)).toMatchObject({
      ok: true,
      complete: true,
    });
  });

  it('a bundle of a run that has not ended is not complete', async () => {
    const { ledger, blobs } = await setup();
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    expect(verifyBundle(bytes)).toMatchObject({ ok: true, complete: false });
  });

  it('a manifest and seal both rewritten still fails against the server that sealed it', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    const forged = rewrite(bytes, (rs, m) => {
      rs.splice(-2);
      m['count'] = rs.length;
      m['last'] = { seq: rs.at(-1)!.seq, hash: rs.at(-1)!.hash };
      m['seal'] = { seq: rs.at(-1)!.seq, hash: rs.at(-1)!.hash, at: meta.exportedAt };
    });
    expect(verifyBundle(forged).ok).toBe(true);
    const r = await verifyBundleAgainst(forged, ledger, async () => true);
    expect(r).toMatchObject({ ok: false, anchored: true, anchor: { ok: false } });
    const honest = await verifyBundleAgainst(bytes, ledger, async () => true);
    expect(honest).toMatchObject({ ok: true, anchored: true, anchor: { ok: true } });
  });

  it('a body that was swapped or left out fails at the record that points to it', async () => {
    const { ledger, blobs, rec } = await setup();
    await rec.closeRun('run_1');
    const { bytes } = await exportRunBundle(ledger, blobs, 'run_1', meta);
    const entries = readTar(gunzipSync(bytes));
    const blob = entries.find((e) => e.name.startsWith('blobs/'))!;
    blob.bytes = new Uint8Array([1, 2, 3]);
    expect(verifyBundle(gzipSync(writeTar(entries))).firstBreak).toMatchObject({
      seq: 2,
      reason: 'blob_mismatch',
    });
    const without = entries.filter((e) => !e.name.startsWith('blobs/'));
    expect(verifyBundle(gzipSync(writeTar(without))).firstBreak).toMatchObject({
      seq: 2,
      reason: 'blob_missing',
    });
  });

  it('something that is not a bundle is said to be one that cannot be read', () => {
    expect(verifyBundle(new TextEncoder().encode('hello')).firstBreak?.reason).toBe(
      'bundle_invalid',
    );
    expect(verifyBundle(gzipSync(writeTar([]))).firstBreak?.detail).toMatch(/manifest/);
  });
});

describe('control bundles', () => {
  it('a range of the control chain verifies on its own, from the hash it follows', async () => {
    const { ledger, blobs, rec } = await setup();
    for (let i = 0; i < 6; i++)
      await ledger.append({
        chain: 'control',
        actor: { type: 'user', id: 'u1' },
        kind: 'run.updated',
        source: 'api',
        payload: { i },
      });
    await rec.closeRun('run_1');
    const all = await ledger.read('control');
    const from = all[2]!.at;
    const to = all[4]!.at;
    const { bytes, count } = await exportControlBundle(ledger, blobs, { from, to }, meta);
    expect(count).toBe(3);
    const r = verifyBundle(bytes);
    expect(r).toMatchObject({ ok: true, kind: 'control', count: 3 });
    expect(r.complete).toBeUndefined(); // a range has no end to miss
    expect(r.bundle!.manifest).toMatchObject({
      first: { seq: 3, prev: all[1]!.hash },
      requested: { from, to },
    });
    expect((await verifyBundleAgainst(bytes, ledger, async () => true)).anchor).toEqual({
      ok: true,
    });
    const changed = rewrite(bytes, (rs) => {
      rs[1]!.kind = 'run.deleted';
    });
    expect(verifyBundle(changed).firstBreak).toMatchObject({ seq: 4, reason: 'hash_mismatch' });
  });

  it('an empty range is an empty bundle that verifies', async () => {
    const { ledger, blobs } = await setup(1);
    const { bytes, count } = await exportControlBundle(
      ledger,
      blobs,
      { from: '2030-01-01T00:00:00.000Z' },
      meta,
    );
    expect(count).toBe(0);
    expect(verifyBundle(bytes)).toMatchObject({ ok: true, count: 0 });
  });
});
