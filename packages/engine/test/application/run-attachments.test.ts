import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/index.js';
import { priya, setup } from './helpers.js';

const producer = priya;
const upload = (h: ReturnType<typeof setup>, name: string, size: number) =>
  h.p.artifacts.put({
    name,
    type: 'input',
    mediaType: 'text/plain',
    producer,
    bytes: new Uint8Array(size).fill(65),
  });
const create = (h: ReturnType<typeof setup>, attachments: string[]) =>
  h.engine.runs.create({ packId: 'pack_demo', input: { text: 'read these', attachments } }, priya);

describe('a run created with attached files (input.attachments)', () => {
  it('records the ids on the run and names the files, not their bytes, in run.created', async () => {
    const h = setup();
    const a = await upload(h, 'notes.txt', 10);
    const b = await upload(h, 'b.txt', 20);
    const run = await create(h, [a.id, b.id]);
    expect(run.input.attachments).toEqual([a.id, b.id]);
    const events = await h.p.events.read({ topics: [`run:${run.id}`] });
    const created = events.find((e) => e.type === 'run.created')!;
    expect(created.data['attachments']).toEqual([
      { id: a.id, name: 'notes.txt', mediaType: 'text/plain', size: 10 },
      { id: b.id, name: 'b.txt', mediaType: 'text/plain', size: 20 },
    ]);
    expect(JSON.stringify(created.data)).not.toContain('AAAA');
  });

  it('adds nothing to run.created for a run without files', async () => {
    const h = setup();
    const run = await h.engine.runs.create({ packId: 'pack_demo', input: { text: 'x' } }, priya);
    const events = await h.p.events.read({ topics: [`run:${run.id}`] });
    expect(events.find((e) => e.type === 'run.created')!.data['attachments']).toBeUndefined();
  });

  it('refuses an unknown id, naming the field', async () => {
    const h = setup();
    const err = (await create(h, ['art_missing']).catch((e: unknown) => e)) as DomainError;
    expect(err).toBeInstanceOf(DomainError);
    expect(err.problemCode).toBe('validation_failed');
    expect(err.details?.errors).toEqual([
      { field: 'input.attachments', message: expect.stringContaining('art_missing') },
    ]);
  });

  it('refuses more files than the limit, and the same file twice', async () => {
    const h = setup(undefined, { attachments: { maxPerRun: 2 } });
    const [a, b, c] = [await upload(h, 'a', 1), await upload(h, 'b', 1), await upload(h, 'c', 1)];
    await expect(create(h, [a!.id, b!.id, c!.id])).rejects.toMatchObject({
      code: 'invalid_option',
    });
    await expect(create(h, [a!.id, a!.id])).rejects.toThrow('twice');
    await expect(create(h, [a!.id, b!.id])).resolves.toMatchObject({ status: 'planning' });
  });

  it('allows 20 files by default and refuses 21', async () => {
    const h = setup();
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push((await upload(h, `f${i}`, 1)).id);
    await expect(create(h, ids)).rejects.toThrow('at most 20');
    await expect(create(h, ids.slice(0, 20))).resolves.toBeDefined();
  });

  it('refuses files that add up to more than the total limit', async () => {
    const h = setup(undefined, { attachments: { maxTotalBytes: 25 } });
    const a = await upload(h, 'a', 15);
    const b = await upload(h, 'b', 15);
    await expect(create(h, [a.id, b.id])).rejects.toThrow('at most 25');
    await expect(create(h, [a.id])).resolves.toBeDefined();
  });
});
