import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StudioDocument, StudioOptions, StudioPack } from '@kramahq/contract';
import { describe, expect, it, vi } from 'vitest';
import type { StudioChanges } from '@/api/studio';
import { TeamTab } from '@/components/studio/tab-team';
import { ToastProvider } from '@/components/ui/toast';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

const agent = (id: string, over: object = {}) => ({
  id,
  role: id,
  description: `What ${id} does`,
  kind: 'own',
  lead: false,
  backend: { id: 'a2a-claude', label: 'Claude' },
  tools: [],
  skills: [],
  secrets: [],
  calls: [],
  calledBy: [],
  depth: 1,
  ...over,
});
const document = {
  outline: {
    lead: 'lead',
    agents: [
      agent('lead', { lead: true, calls: [{ agent: 'fact-checker', hint: 'After the draft' }] }),
      agent('fact-checker'),
      agent('designer'),
    ],
    levels: [],
    steps: [],
    stops: [{ index: 0, text: 'Ask', standalone: true, certain: true }],
    inputs: [],
  },
  files: [],
  text: '',
  issues: [{ severity: 'error', message: 'No instructions', target: { agent: 'designer' } }],
  sources: {},
} as unknown as StudioDocument;
const options = {
  backends: [],
  pool: [],
  secrets: [],
  packs: [],
  may: { edit: true, publish: true, allow: true },
} as unknown as StudioOptions;

function show() {
  const root = createRootRoute({
    component: () => (
      <TeamTab
        name="notes"
        pack={{} as StudioPack}
        document={document}
        options={options}
        changes={{ send: vi.fn(), flush: vi.fn() } as unknown as StudioChanges}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const button = (name: string) => screen.findByRole('button', { name });

describe('the Team tab of a pack in the Studio', () => {
  it('edits an agent, and when it is called, from its detail', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await button('Fact checker'));
    expect(screen.getByText('After the draft')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Edit agent' }).getAttribute('href')).toBe(
      '/studio/p/notes/agent/fact-checker',
    );
    await user.click(await button('Edit when it is called'));
    expect(await screen.findByText('When should lead call fact-checker?')).toBeTruthy();
  });

  it('flags an agent nobody calls that needs fixing, and lets a person choose who calls it', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await button('Designer, Needs fixing'));
    await user.click(await button('Choose who calls it'));
    expect(await screen.findByText('Who should call designer?')).toBeTruthy();
  });

  it('says when the team asks a person', async () => {
    show();
    expect(await button('Asks a person at 1 point')).toBeTruthy();
    expect(screen.getByText('3 agents')).toBeTruthy();
    expect(await button('Add agent for Lead to call')).toBeTruthy();
  });
});
