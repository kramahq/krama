import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StudioDocument, StudioOptions } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioChanges } from '@/api/studio';
import { AddAgentDialog } from '@/components/studio/add-agent-dialog';
import { ToastProvider } from '@/components/ui/toast';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const agent = (over: Record<string, unknown> = {}) => ({
  id: 'contract-reviewer',
  name: 'Contract reviewer',
  purpose: 'Reads a contract and flags the clauses to look at',
  description: 'Reads the contract you give it and lists the risky clauses.',
  purposes: ['contracts', 'legal review'],
  origin: 'reviewed',
  status: 'allowed',
  version: '1.2.0',
  backends: ['a2a-claude'],
  tools: [{ name: 'files', tool: 'file-reader', label: 'File reader', status: 'allowed' }],
  secrets: [{ variable: 'LEGAL_DB_TOKEN', description: 'Reads the clause library' }],
  cost: { level: 'medium', note: 'About one long document per run' },
  risk: 'read',
  riskNote: '',
  source: { kind: 'embedded' },
  ...over,
});

const detail = (over: Record<string, unknown> = {}) => ({
  ...agent(over),
  places: [
    { kind: 'server', label: 'Inside Krama', verdict: 'yes', reasons: [] },
    {
      kind: 'runner',
      id: 'r1',
      label: 'Priya laptop',
      verdict: 'no',
      reasons: ['Claude is not set up on this machine'],
    },
  ],
  usedBy: [],
  usesTracked: false,
  instructions: 'Read the contract. List the clauses.',
  ...over,
});

const asUser = () =>
  (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({ ...me, roles: ['requester'] });

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('Find an agent, the list', () => {
  it('shows agents in plain words, never the raw values', async () => {
    asUser();
    calls().listCatalogueAgents!.mockResolvedValue(
      page([
        agent(),
        agent({
          id: 'billing/eu',
          name: 'Invoice sender',
          purpose: 'Sends invoices',
          status: 'candidate',
          origin: 'installed',
          risk: 'unknown',
          cost: { level: 'unknown', note: '' },
          source: { kind: 'git', git: 'github.com/acme/agents@abc123#billing' },
        }),
      ]),
    );
    renderApp('/agent-catalogue');
    expect(await screen.findByRole('heading', { name: 'Find an agent' })).toBeTruthy();
    const row = (await screen.findByText('Contract reviewer')).closest('a')!;
    expect(row.getAttribute('href')).toBe('/agent-catalogue/contract-reviewer');
    expect(within(row).getByText('Only reads')).toBeTruthy();
    expect(within(row).getByText('Allowed')).toBeTruthy();
    expect(within(row).getByText('Reviewed by Krama')).toBeTruthy();
    expect(within(row).getByText('Medium cost')).toBeTruthy();
    const other = screen.getByText('Invoice sender').closest('a')!;
    // An installed agent's id has a slash: the link carries it encoded.
    expect(other.getAttribute('href')).toBe('/agent-catalogue/billing%2Feu');
    expect(within(other).getByText('Not known')).toBeTruthy();
    expect(within(other).getByText('Not allowed yet')).toBeTruthy();
    expect(within(other).getByText('Installed here')).toBeTruthy();
    expect(within(other).queryByText('Cost not known')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(/candidate|embedded|\bread\b|unknown/);
    expect(screen.getByRole('link', { name: 'Installed agents' }).getAttribute('href')).toBe(
      '/agents',
    );
  });

  it('says plainly when nothing fits a search', async () => {
    asUser();
    calls().listCatalogueAgents!.mockImplementation(async ({ query }: { query: { q?: string } }) =>
      query.q ? { items: [], note: 'No agent here does that.' } : page([agent()]),
    );
    renderApp('/agent-catalogue?q=fax%20a%20letter');
    expect(await screen.findByText('No agent fits "fax a letter"')).toBeTruthy();
    expect(
      screen.getByText(
        'Nothing here does that yet. Try other words, or make a new agent for it in the Studio.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('No agent here does that.')).toBeNull();
    expect(calls().listCatalogueAgents).toHaveBeenCalledWith({
      query: expect.objectContaining({ q: 'fax a letter' }),
    });
  });
});

describe('Find an agent, one agent', () => {
  it('shows what it needs and where it can run, and keeps the administrator part from others', async () => {
    asUser();
    calls().getCatalogueAgent!.mockResolvedValue(
      detail({
        tools: [
          { name: 'files', tool: 'file-reader', label: 'File reader', status: 'allowed' },
          { name: 'mail', tool: 'mailer', label: 'Mailer', status: 'candidate' },
        ],
      }),
    );
    renderApp('/agent-catalogue/contract-reviewer');
    expect(await screen.findByRole('heading', { name: 'Contract reviewer' })).toBeTruthy();
    expect(screen.getByText(/It only reads\. It cannot change anything\./)).toBeTruthy();
    expect(screen.getByText('File reader').closest('a')!.getAttribute('href')).toBe(
      '/tools/file-reader',
    );
    expect(screen.getByText(/has to be allowed before this agent can be added/)).toBeTruthy();
    expect(screen.getByText('LEGAL_DB_TOKEN')).toBeTruthy();
    expect(screen.getByText(/A value is never shown/)).toBeTruthy();
    const laptop = screen.getByText('Priya laptop').closest('li')!;
    expect(within(laptop).getByText('Cannot run')).toBeTruthy();
    expect(within(laptop).getByText('Claude is not set up on this machine')).toBeTruthy();
    expect(screen.getByText(/A full copy is written into the team/)).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Add it to a team in the Studio' }).getAttribute('href'),
    ).toBe('/studio');
    expect(screen.queryByRole('heading', { name: 'Allowed here?' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Allow|Block/ })).toBeNull();
    expect(screen.getByText('An administrator allows or blocks agents.')).toBeTruthy();
  });

  it('lets an administrator allow an agent, with the id encoded in the request', async () => {
    calls().getCatalogueAgent!.mockResolvedValue(
      detail({
        id: 'billing/eu',
        name: 'Invoice sender',
        origin: 'installed',
        status: 'candidate',
        source: { kind: 'git', git: 'github.com/acme/agents@abc123#billing' },
        instructions: undefined,
        usesTracked: true,
        usedBy: [{ where: 'installed', pack: 'finance-pack', agent: 'sender', ref: 'abc123' }],
      }),
    );
    calls().updateCatalogueAgent!.mockResolvedValue(agent({ status: 'allowed' }));
    renderApp('/agent-catalogue/billing%2Feu');
    expect(await screen.findByRole('heading', { name: 'Allowed here?' })).toBeTruthy();
    expect(calls().getCatalogueAgent).toHaveBeenCalledWith({ params: { id: 'billing/eu' } });
    expect(screen.getByText('sender in finance-pack')).toBeTruthy();
    expect(screen.getByText('github.com/acme/agents@abc123#billing')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Versions, update and roll back' }).getAttribute('href'),
    ).toBe('/agents/billing%2Feu');
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
    await waitFor(() =>
      expect(calls().updateCatalogueAgent).toHaveBeenCalledWith({
        params: { id: 'billing/eu' },
        body: { status: 'allowed' },
      }),
    );
    expect(await screen.findByText('Invoice sender is allowed')).toBeTruthy();
  });

  it('says there is no such agent for an id that does not exist', async () => {
    calls().getCatalogueAgent!.mockRejectedValue(new ApiError('No such agent', 404));
    renderApp('/agent-catalogue/nope');
    expect(await screen.findByText('There is no such agent')).toBeTruthy();
  });
});

describe('Find an agent, in the Studio', () => {
  function renderDialog(send = vi.fn().mockResolvedValue({})) {
    const changes = { send } as unknown as StudioChanges;
    const onClose = vi.fn();
    const document = {
      outline: { agents: [{ id: 'lead', role: 'lead', kind: 'own', lead: true, calls: [] }] },
    } as unknown as StudioDocument;
    const options = { pool: [], secrets: [] } as unknown as StudioOptions;
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
    });
    const root = createRootRoute({
      component: () => (
        <AddAgentDialog
          open
          onClose={onClose}
          name="legal-pack"
          document={document}
          options={options}
          changes={changes}
          caller="lead"
        />
      ),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <RouterProvider router={router as never} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    return { send, onClose };
  }

  it('adds the chosen allowed agent from the catalogue', async () => {
    calls().listCatalogueAgents!.mockResolvedValue(page([agent()]));
    const { send, onClose } = renderDialog();
    await userEvent.click(
      await screen.findByRole('radio', { name: /An agent from the catalogue/ }),
    );
    expect(calls().listCatalogueAgents).toHaveBeenCalledWith({
      query: expect.objectContaining({ status: 'allowed' }),
    });
    await userEvent.click(await screen.findByRole('radio', { name: /Contract reviewer/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add agent' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        op: 'addAgent',
        id: 'contract-reviewer',
        agent: { kind: 'catalogue', agent: 'contract-reviewer' },
        calledBy: [{ agent: 'lead' }],
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('says so when no agent is allowed yet', async () => {
    calls().listCatalogueAgents!.mockResolvedValue(page([]));
    renderDialog();
    await userEvent.click(
      await screen.findByRole('radio', { name: /An agent from the catalogue/ }),
    );
    expect(await screen.findByText(/No agent is allowed here yet\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Find an agent' }).getAttribute('href')).toBe(
      '/agent-catalogue',
    );
  });
});
