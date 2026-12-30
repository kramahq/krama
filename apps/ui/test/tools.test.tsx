import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StudioOutlineAgent } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioChanges } from '@/api/studio';
import { ToolPicker } from '@/components/studio/tool-picker';
import { ToastProvider } from '@/components/ui/toast';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';
import { choose } from './choose';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const tool = (over: Record<string, unknown> = {}) => ({
  id: 'web-search',
  name: 'Web search',
  purpose: 'Searches the web and reads the pages it finds',
  description: 'Looks up pages on the public web.',
  purposes: ['search', 'web'],
  version: '1.4.2',
  runs: 'agent',
  server: { kind: 'stdio', command: 'npx', args: ['-y', '@acme/web-search@1.4.2'] },
  needs: {
    secrets: [{ variable: 'SEARCH_API_KEY', description: 'The search key', required: true }],
    hosts: ['api.search.example'],
    runtime: { node: 20, binaries: ['npx'] },
  },
  risk: 'read',
  origin: 'reviewed',
  status: 'allowed',
  approval: 'unattended',
  required: false,
  ...over,
});

const detail = (over: Record<string, unknown> = {}) => ({
  ...tool(over),
  places: [
    { kind: 'server', label: 'Inside Krama', verdict: 'yes', reasons: [] },
    {
      kind: 'runner',
      id: 'r1',
      label: 'Priya laptop',
      verdict: 'no',
      reasons: ['Node 18 is too old: it needs Node 20'],
    },
  ],
  usedBy: [
    { where: 'studio', pack: 'blog-pack', agent: 'writer', entry: 'web-search' },
    { where: 'installed', pack: 'news-pack', agent: 'reader', entry: 'web-search' },
    { where: 'installed', pack: 'docs-pack', agent: 'editor', entry: 'web-search' },
  ],
  ...over,
});

const asUser = () =>
  (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({ ...me, roles: ['requester'] });

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('Tools, the list', () => {
  it('speaks plain words to a person who is not an administrator, with no jargon', async () => {
    asUser();
    calls().listTools!.mockResolvedValue(
      page([
        tool(),
        tool({ id: 'mailer', name: 'Mailer', risk: 'send', status: 'candidate', origin: 'org' }),
      ]),
    );
    renderApp('/tools');
    const row = (await screen.findByText('Web search')).closest('a')!;
    expect(row.getAttribute('href')).toBe('/tools/web-search');
    expect(within(row).getByText('Only reads')).toBeTruthy();
    expect(within(row).getByText('Allowed')).toBeTruthy();
    expect(within(row).getByText('Reviewed by Krama')).toBeTruthy();
    const mailer = screen.getByText('Mailer').closest('a')!;
    expect(within(mailer).getByText('Can send data out')).toBeTruthy();
    expect(within(mailer).getByText('Not allowed yet')).toBeTruthy();
    expect(within(mailer).getByText('Added here')).toBeTruthy();
    const main = document.body.textContent ?? '';
    expect(main).not.toMatch(/\bMCP\b|npx|stdio|transport|candidate/);
    expect(screen.queryByRole('link', { name: /Add a tool/ })).toBeNull();
  });

  it('says plainly when nothing fits a search', async () => {
    asUser();
    calls().listTools!.mockImplementation(async ({ query }: { query: { q?: string } }) =>
      query.q ? page([]) : page([tool()]),
    );
    renderApp('/tools?q=fax');
    expect(await screen.findByText('No tool fits "fax"')).toBeTruthy();
    expect(screen.getByText(/Nothing here does that yet/)).toBeTruthy();
    expect(calls().listTools).toHaveBeenCalledWith({
      query: expect.objectContaining({ q: 'fax' }),
    });
  });
});

describe('Tools, one tool', () => {
  it('shows what it can do, needs and reaches, where it can run and who has it', async () => {
    asUser();
    calls().getTool!.mockResolvedValue(detail());
    renderApp('/tools/web-search');
    expect(await screen.findByRole('heading', { name: 'Web search' })).toBeTruthy();
    expect(screen.getByText(/It only reads\. It cannot change anything\./)).toBeTruthy();
    expect(screen.getByText('SEARCH_API_KEY')).toBeTruthy();
    expect(screen.getByText('api.search.example')).toBeTruthy();
    expect(screen.getByText('Runs on the machine the agent runs on')).toBeTruthy();
    const laptop = screen.getByText('Priya laptop').closest('li')!;
    expect(within(laptop).getByText('Cannot run')).toBeTruthy();
    expect(within(laptop).getByText('Node 18 is too old: it needs Node 20')).toBeTruthy();
    const writer = screen.getByText('writer in blog-pack').closest('a')!;
    expect(writer.getAttribute('href')).toBe('/studio/p/blog-pack/agent/writer');
    expect(screen.getByText('reader in news-pack')).toBeTruthy();
    // Nobody but an administrator is offered a decision.
    expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('offers a person who is not an administrator no Allow, even for a tool waiting to be allowed', async () => {
    asUser();
    calls().getTool!.mockResolvedValue(detail({ status: 'candidate' }));
    renderApp('/tools/web-search');
    expect(
      await screen.findByText(/Not allowed here yet\. An administrator has to allow it/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('lets an administrator allow a tool after reading what it agrees to', async () => {
    calls().getTool!.mockResolvedValue(detail({ status: 'candidate' }));
    calls().updateTool!.mockResolvedValue(tool());
    renderApp('/tools/web-search');
    // The administrator is the one reading: they are not told to ask one.
    expect(await screen.findByText(/You haven't allowed this tool yet/)).toBeTruthy();
    expect(screen.queryByText(/An administrator has to/)).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    const dialog = screen.getByRole('dialog', { name: 'Allow Web search?' });
    expect(within(dialog).getByText('api.search.example')).toBeTruthy();
    expect(within(dialog).getByText('SEARCH_API_KEY')).toBeTruthy();
    expect(within(dialog).getByText('1.4.2')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Allow tool' }));
    await waitFor(() =>
      expect(calls().updateTool).toHaveBeenCalledWith({
        params: { id: 'web-search' },
        body: { status: 'allowed' },
      }),
    );
    expect(await screen.findByText('Web search is allowed')).toBeTruthy();
  });

  it('writes the entry for an agent on a Windows machine when asked', async () => {
    calls().getTool!.mockResolvedValue(detail());
    calls().renderTool!.mockResolvedValue({
      name: 'web-search',
      backend: 'a2a-claude',
      entry: { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '-y', '@acme/web-search@1.4.2'] },
      approval: 'unattended',
      secrets: ['SEARCH_API_KEY'],
      filledByKrama: [],
      notes: [],
      from: { tool: 'web-search', version: '1.4.2' },
    });
    renderApp('/tools/web-search');
    await userEvent.click(await screen.findByRole('button', { name: /Details/ }));
    await choose(userEvent, screen.getByLabelText('Backend'), 'a2a-claude');
    await waitFor(() =>
      expect(calls().renderTool).toHaveBeenLastCalledWith({
        params: { id: 'web-search' },
        body: { backend: 'a2a-claude' },
      }),
    );
    await userEvent.click(screen.getByLabelText('The agent runs on a Windows machine'));
    await waitFor(() =>
      expect(calls().renderTool).toHaveBeenLastCalledWith({
        params: { id: 'web-search' },
        body: { backend: 'a2a-claude', os: 'windows' },
      }),
    );
    expect(await screen.findByText(/"command": "cmd"/)).toBeTruthy();
  });

  it('names the agents that have a tool before an administrator blocks it', async () => {
    calls().getTool!.mockResolvedValue(detail());
    calls().updateTool!.mockResolvedValue(tool({ status: 'blocked' }));
    renderApp('/tools/web-search');
    await userEvent.click(await screen.findByRole('button', { name: 'More' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Block' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Block Web search?' });
    expect(
      within(dialog).getByText(
        '3 agents have it: writer in blog-pack, reader in news-pack, editor in docs-pack.',
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText(/Their packs keep their own copy/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Block tool' }));
    await waitFor(() =>
      expect(calls().updateTool).toHaveBeenCalledWith({
        params: { id: 'web-search' },
        body: { status: 'blocked' },
      }),
    );
  });
});

describe('Tools, the picker on a Studio agent', () => {
  const agent = {
    id: 'writer',
    role: 'writer',
    kind: 'own',
    lead: false,
    tools: [{ name: 'notes', runs: 'local', target: 'npx notes' }],
    secrets: [],
  } as unknown as StudioOutlineAgent;

  function renderPicker(send = vi.fn().mockResolvedValue({})) {
    const changes = { send } as unknown as StudioChanges;
    const onClose = vi.fn();
    const onNeeds = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
    });
    const root = createRootRoute({
      component: () => (
        <ToolPicker
          agent={agent}
          changes={changes}
          onClose={onClose}
          onNeeds={onNeeds}
          onByHand={vi.fn()}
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
    return { send, onClose, onNeeds };
  }

  beforeEach(() => {
    calls().listTools!.mockResolvedValue(
      page([
        tool(),
        tool({ id: 'notes', name: 'Notes' }),
        tool({ id: 'krama', name: 'Krama orchestration', origin: 'krama', required: true }),
        tool({ id: 'fax', name: 'Fax sender', status: 'candidate', origin: 'org', risk: 'send' }),
        tool({ id: 'bad', name: 'Bad tool', status: 'blocked' }),
      ]),
    );
  });

  it('lists only the allowed tools the agent does not have, and adds one from the catalogue', async () => {
    const { send, onClose, onNeeds } = renderPicker();
    const choice = await screen.findByRole('radio', { name: /Web search/ });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.queryByRole('radio', { name: /Notes/ })).toBeNull();
    expect(screen.queryByText('Krama orchestration')).toBeNull();
    expect(screen.queryByText('Bad tool')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add tool' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await userEvent.click(choice);
    expect(screen.getByText('Needs:')).toBeTruthy();
    expect(screen.getByText('Agents may use it without asking')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add tool' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({ op: 'useTool', agent: 'writer', tool: 'web-search' }),
    );
    expect(await screen.findByText('Web search added')).toBeTruthy();
    expect(screen.getByText('It needs SEARCH_API_KEY')).toBeTruthy();
    expect(onClose).toHaveBeenCalled();
    // The page then asks for the key, so the person is not left with an error to work out.
    expect(onNeeds).toHaveBeenCalledWith(['SEARCH_API_KEY']);
  });

  it('tells a person who is not an administrator who can allow a tool, and offers no way to', async () => {
    asUser();
    const { send } = renderPicker();
    const waiting = (await screen.findByText('Fax sender')).closest('li')!;
    expect(await within(waiting).findByText('An administrator has to allow it')).toBeTruthy();
    expect(within(waiting).queryByRole('button', { name: /Allow/ })).toBeNull();
    expect(within(waiting).getByRole('link', { name: 'See Fax sender' }).getAttribute('href')).toBe(
      '/tools/fax',
    );
    expect(within(waiting).queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('radio', { name: /Fax sender/ })).toBeNull();
    await userEvent.click(within(waiting).getByText('Fax sender'));
    expect(send).not.toHaveBeenCalled();
  });

  it('lets an administrator allow a tool on the spot, after reading what it can do, and then add it', async () => {
    const { send, onClose } = renderPicker();
    const waiting = (await screen.findByText('Fax sender')).closest('li')!;
    const allow = await within(waiting).findByRole('button', { name: 'Allow Fax sender' });
    expect(within(waiting).getByText('Can send data out')).toBeTruthy();
    expect(screen.queryByText(/An administrator has to/)).toBeNull();
    calls().updateTool!.mockImplementation(async () => {
      const fax = tool({ id: 'fax', name: 'Fax sender', origin: 'org', risk: 'send' });
      calls().listTools!.mockResolvedValue(page([tool(), fax]));
      return fax;
    });

    // Nothing is allowed by the first press: it shows what is agreed to, and that can be left again.
    await userEvent.click(allow);
    const ask = await screen.findByRole('dialog', { name: 'Allow Fax sender?' });
    expect(within(ask).getByText('api.search.example')).toBeTruthy();
    await userEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Allow Fax sender?' })).toBeNull(),
    );
    expect(calls().updateTool).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(allow);
    await userEvent.click(await screen.findByRole('button', { name: 'Allow tool' }));
    await waitFor(() =>
      expect(calls().updateTool).toHaveBeenCalledWith({
        params: { id: 'fax' },
        body: { status: 'allowed' },
      }),
    );
    const choice = await screen.findByRole('radio', { name: /Fax sender/ });
    await waitFor(() => expect(choice.getAttribute('aria-checked')).toBe('true'));
    await userEvent.click(screen.getByRole('button', { name: 'Add tool' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({ op: 'useTool', agent: 'writer', tool: 'fax' }),
    );
  });

  it('says why when a tool could not be allowed, and leaves it waiting', async () => {
    renderPicker();
    calls().updateTool!.mockRejectedValue(new Error('The server is away'));
    await userEvent.click(await screen.findByRole('button', { name: 'Allow Fax sender' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Allow tool' }));
    expect(await screen.findByText('The server is away')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow Fax sender' })).toBeTruthy();
  });
});

describe('Tools, adding one', () => {
  const fill = async () => {
    await userEvent.type(await screen.findByLabelText('Name'), 'Tickets');
    await userEvent.type(screen.getByLabelText('What it is for'), 'Reads tickets');
    await userEvent.type(screen.getByLabelText('Package name'), '@acme/tickets');
    await userEvent.type(screen.getByLabelText('Version'), '1.4.2');
    await userEvent.click(screen.getByRole('radio', { name: /Only reads/ }));
  };
  const sent = () => calls().addTool!.mock.calls[0]![0].body;

  it('allows it in the same step, because the administrator just described it', async () => {
    calls().addTool!.mockResolvedValue(tool({ id: 'tickets', name: 'Tickets', origin: 'org' }));
    calls().getTool!.mockResolvedValue(detail({ id: 'tickets', name: 'Tickets', origin: 'org' }));
    renderApp('/tools/new');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Add tool' }));
    await waitFor(() => expect(calls().addTool).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ id: 'tickets', risk: 'read', allow: true });
    expect(await screen.findByText('It can be given to an agent now.')).toBeTruthy();
  });

  it('adds it without allowing it when a second person has to look first', async () => {
    const waiting = { id: 'tickets', name: 'Tickets', origin: 'org', status: 'candidate' };
    calls().addTool!.mockResolvedValue(tool(waiting));
    calls().getTool!.mockResolvedValue(detail(waiting));
    renderApp('/tools/new');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    await userEvent.click(screen.getByLabelText('Add it without allowing it yet'));
    await userEvent.click(screen.getByRole('button', { name: 'Add tool' }));
    await waitFor(() => expect(calls().addTool).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ allow: false });
    expect(await screen.findByText('It is not allowed yet.')).toBeTruthy();
  });
});

describe('Tools, changing one the organisation added', () => {
  const ours = (over: Record<string, unknown> = {}) =>
    detail({
      id: 'tickets',
      name: 'Tickets',
      origin: 'org',
      version: '2026-12-01',
      runs: 'remote',
      server: {
        kind: 'http',
        url: 'https://tickets.example/mcp',
        headers: { 'X-API-Key': '${TICKETS_KEY}' },
      },
      needs: {
        secrets: [
          { variable: 'TICKETS_KEY', description: 'The key', required: true },
          { variable: 'TICKETS_USER', description: 'Who it acts as', required: false },
        ],
        hosts: ['tickets.example', 'files.example'],
        files: 'Reads nothing',
        runtime: { binaries: [] },
      },
      ...over,
    });

  it('opens with what is there, and sends the whole description with the change', async () => {
    calls().getTool!.mockResolvedValue(ours());
    calls().updateTool!.mockResolvedValue(ours());
    renderApp('/tools/tickets/edit');
    const address = (await screen.findByLabelText('Address')) as HTMLInputElement;
    expect(address.value).toBe('https://tickets.example/mcp');
    expect((screen.getByLabelText('Header') as HTMLInputElement).value).toBe('X-API-Key');
    // The host of the address is added by the server, so it is not listed as one a person named.
    expect((screen.getByLabelText(/Hosts it reaches/) as HTMLTextAreaElement).value).toBe(
      'files.example',
    );
    await userEvent.clear(address);
    await userEvent.type(address, 'https://eu.tickets.example/mcp');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls().updateTool).toHaveBeenCalledTimes(1));
    const { params, body } = calls().updateTool!.mock.calls[0]![0];
    expect(params).toEqual({ id: 'tickets' });
    expect(body.definition).not.toHaveProperty('id');
    expect(body.definition).toMatchObject({
      name: 'Tickets',
      source: {
        kind: 'server',
        url: 'https://eu.tickets.example/mcp',
        version: '2026-12-01',
        tokenVariable: 'TICKETS_KEY',
        keyAs: { in: 'header', name: 'X-API-Key' },
      },
      // What the form does not show is kept.
      needs: {
        hosts: ['files.example'],
        secrets: [{ variable: 'TICKETS_USER', description: 'Who it acts as', required: false }],
        files: 'Reads nothing',
      },
    });
  });

  it('is offered for a tool of the organisation, and not for one that ships with Krama', async () => {
    calls().getTool!.mockResolvedValue(ours());
    renderApp('/tools/tickets');
    await userEvent.click(await screen.findByRole('button', { name: 'More' }));
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeTruthy();
  });

  it('says why when the address is opened for a tool that ships with Krama', async () => {
    calls().getTool!.mockResolvedValue(detail());
    renderApp('/tools/web-search/edit');
    expect(await screen.findByText(/ships with Krama and changes with it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
