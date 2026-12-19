import { page, renderedTool, tool, toolDetail } from '@kramahq/contract';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildMock, type MockApp } from '../src/app.js';

/** The tool catalogue in the mock: the Tools pages work under `pnpm dev:ui` (#145). */
let mock: MockApp;
beforeEach(async () => {
  mock = await buildMock({ autoProgress: false });
});
afterAll(async () => mock?.app.close());

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  mock.app.inject({ method, url: `/api/v1${url}`, ...(payload ? { payload } : {}) });

describe('the tool catalogue in the mock', () => {
  it('lists and shows tools in the contract’s shape, and searches by purpose', async () => {
    const list = await call('GET', '/tools');
    expect(list.statusCode).toBe(200);
    expect(page(tool).safeParse(list.json()).success).toBe(true);
    expect(list.json().items.map((t: { id: string }) => t.id)).toContain('web-search');
    expect((await call('GET', '/tools?q=search')).json().items).toHaveLength(1);
    const one = await call('GET', '/tools/web-search');
    expect(toolDetail.safeParse(one.json()).success).toBe(true);
    expect((await call('GET', '/tools/nothing')).statusCode).toBe(404);
  });

  it('allows a tool, then writes its entry, with cmd /c for a Windows agent', async () => {
    expect(
      (await call('POST', '/tools/web-search/render', { backend: 'a2a-claude' })).statusCode,
    ).toBe(409);
    expect((await call('PATCH', '/tools/web-search', { status: 'allowed' })).json().status).toBe(
      'allowed',
    );
    const plain = (
      await call('POST', '/tools/web-search/render', { backend: 'a2a-claude' })
    ).json();
    expect(renderedTool.safeParse(plain).success).toBe(true);
    expect(plain.entry).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(plain.secrets).toEqual(['BRAVE_API_KEY']);
    const win = (
      await call('POST', '/tools/web-search/render', { backend: 'a2a-opencode', os: 'windows' })
    ).json();
    expect(win.entry.command.slice(0, 3)).toEqual(['cmd', '/c', 'npx']);
  });

  it('adds a tool as a candidate and removes only the organisation’s own', async () => {
    const added = await call('POST', '/tools', {
      id: 'notes',
      name: 'Notes',
      purpose: 'Keeps notes',
      source: { kind: 'package', package: '@acme/notes-mcp', version: '1.0.0' },
      risk: 'write',
    });
    expect(added.statusCode).toBe(201);
    expect(tool.safeParse(added.json()).success).toBe(true);
    expect(added.json()).toMatchObject({ status: 'candidate', origin: 'org', approval: 'ask' });
    expect((await call('DELETE', '/tools/web-search')).statusCode).toBe(409);
    expect((await call('DELETE', '/tools/notes')).statusCode).toBe(204);
  });
});
