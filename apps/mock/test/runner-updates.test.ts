import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMock, type MockApp } from '../src/app.js';

let mock: MockApp;
let base: string;
beforeAll(async () => {
  mock = await buildMock({ autoProgress: false });
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const a = mock.app.server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(async () => mock?.app.close());

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe('runner updates in the mock', () => {
  it('works out the update state, refuses a pin without a version, and edits the rollout', async () => {
    await call('POST', '/__mock/runners', { name: 'Laptop' });
    let list = await call('GET', '/api/v1/runners');
    const r = list.body.items[0];
    expect(r.update).toMatchObject({ state: 'available', current: '0.9.0', target: '1.0.0' });
    expect(r.backends.find((b: any) => b.id === 'a2a-codex').cli.tooOld).toBe(true);

    expect((await call('PUT', '/api/v1/runner-settings', { updatePolicy: 'pinned' })).status).toBe(
      422,
    );
    expect((await call('PUT', '/api/v1/runner-settings', { updatePolicy: 'approve' })).status).toBe(
      200,
    );
    list = await call('GET', '/api/v1/runners');
    expect(list.body.items[0].update).toMatchObject({
      state: 'awaiting_approval',
      target: '1.0.0',
    });
    await call('PUT', '/api/v1/runner-settings', { approvedVersion: '1.0.0' });
    list = await call('GET', '/api/v1/runners');
    expect(list.body.items[0].update.state).toBe('available');

    const bad = await call('PUT', '/api/v1/runner-rollout', { minimum: 'x' });
    expect(bad.status).toBe(422);
    const ok = await call('PUT', '/api/v1/runner-rollout', {
      percentage: 20,
      stopped: true,
      minimum: '0.95.0',
    });
    expect(ok.body).toMatchObject({ canEdit: true, percentage: 20, stopped: true });
    expect(ok.body.versions).toEqual([{ version: '0.9.0', count: 1 }]);
    list = await call('GET', '/api/v1/runners');
    expect(list.body.items[0].update.state).toBe('below_minimum');
  });
});
