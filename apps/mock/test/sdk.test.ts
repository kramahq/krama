import { createClient } from '@kramahq/sdk';
import { runConformance } from '@kramahq/sdk/conformance';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMock, type MockApp } from '../src/app.js';

let mock: MockApp;
let baseUrl: string;
beforeAll(async () => {
  mock = await buildMock({ autoProgress: false });
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = mock.app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1`;
});
afterAll(async () => mock?.app.close());

describe('the SDK against the mock', () => {
  it('passes the shared conformance checks', async () => {
    const results = await runConformance(createClient({ baseUrl }));
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.length).toBeGreaterThan(5);
  });

  it('takes an upload through the SDK helper and serves the bytes back', async () => {
    const client = createClient({ baseUrl });
    const a = await client.artifacts.upload(new Blob(['hello mock'], { type: 'text/plain' }), {
      filename: 'héllo.txt',
    });
    expect(a).toMatchObject({
      name: 'héllo.txt',
      mediaType: 'text/plain',
      size: 10,
      type: 'input',
    });
    const res = await fetch(`${baseUrl}/artifacts/${a.id}/content`);
    expect(await res.text()).toBe('hello mock');
  });
});

describe('changing a schedule, with the same version rule as the server', () => {
  it('needs the current version, refuses a stale one, and bumps the version', async () => {
    const client = createClient({ baseUrl });
    const { items } = await client.api.listSchedules({ query: { limit: 1 } });
    const id = items[0]!.id;
    const read = await client.api.getSchedule({ params: { id } });
    expect(read.version).toBeGreaterThan(0);
    const tag = `v${read.version}`;

    await expect(
      client.api.patchSchedule({ params: { id }, body: { name: 'No tag' } }),
    ).rejects.toMatchObject({ status: 428 });
    await expect(
      client.api.patchSchedule({ params: { id }, body: { name: 'Stale' }, ifMatch: 'v999' }),
    ).rejects.toMatchObject({ status: 412 });

    const saved = await client.api.patchSchedule({
      params: { id },
      body: { name: 'Renamed', trigger: { type: 'interval', everySeconds: 600 } },
      ifMatch: tag,
    });
    expect(saved).toMatchObject({ name: 'Renamed', version: read.version! + 1 });
    expect(saved.trigger).toEqual({ type: 'interval', everySeconds: 600 });
    // the copy the person was editing is now old
    await expect(
      client.api.patchSchedule({ params: { id }, body: { name: 'Again' }, ifMatch: tag }),
    ).rejects.toMatchObject({ status: 412 });
  });
});
