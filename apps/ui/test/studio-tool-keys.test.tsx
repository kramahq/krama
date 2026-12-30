import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StudioDocument, StudioIssue, StudioOptions } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addressWithKey, keyInAddress } from '@/lib/studio';
import { readEntry } from '@/lib/tool-entry';
import { apiMock, resetApi } from './api-mock';
import { choose } from './choose';
import { me } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const missing = (variable: string) =>
  ({
    severity: 'error',
    code: 'unbound_variable',
    path: 'agents.writer.config.mcp.tavily.env.TAVILY_API_KEY',
    message: `It needs the key ${variable} and does not have it yet`,
    target: { agent: 'writer', part: 'secrets', variable },
    fix: 'Give it the key under its secrets.',
  }) as StudioIssue;

const agent = (over: object = {}) => ({
  id: 'writer',
  role: 'Writer',
  description: 'Writes the draft',
  kind: 'own',
  lead: false,
  backend: { id: 'a2a-claude', label: 'Claude' },
  tools: [],
  skills: [],
  secrets: [],
  calls: [],
  calledBy: ['lead'],
  depth: 1,
  ...over,
});

/** Opens the agent's page with these problems, and these keys in Credentials. */
function open(
  o: { issues?: StudioIssue[]; secrets?: string[]; agent?: object; config?: object } = {},
) {
  const document = {
    outline: {
      lead: 'lead',
      agents: [agent(o.agent)],
      levels: [],
      steps: [],
      stops: [],
      inputs: [],
    },
    files: [],
    text: '',
    issues: o.issues ?? [],
    manifest: { agents: { writer: { config: o.config ?? {} } } },
    sources: {},
  } as unknown as StudioDocument;
  calls().getStudioDocument = vi.fn().mockResolvedValue(document);
  calls().getStudioOptions = vi.fn().mockResolvedValue({
    backends: [],
    pool: [],
    secrets: o.secrets ?? [],
    packs: [],
    may: { edit: true, publish: true, allow: true },
  } as unknown as StudioOptions);
  calls().changeStudioPack = vi.fn().mockResolvedValue({ document });
  calls().createOrgSecret = vi.fn().mockResolvedValue({});
  calls().listTools = vi.fn().mockResolvedValue({ items: [], total: 0 });
  renderApp('/studio/p/demo/agent/writer');
}
const sent = () =>
  calls().changeStudioPack!.mock.calls.flatMap(
    (c) => (c[0] as { body: { changes: unknown[] } }).body.changes,
  );

beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().getGitHome = vi.fn().mockResolvedValue({ repositories: [], canEdit: true });
});

describe('Studio: a tool that is missing its key', () => {
  it('takes an administrator from the problem to a saved key, with nothing to work out', async () => {
    open({ issues: [missing('TAVILY_API_KEY')] });
    await userEvent.click(await screen.findByRole('button', { name: 'Give it the key' }));
    const dialog = await screen.findByRole('dialog', { name: 'Give it TAVILY_API_KEY' });
    // The variable is known, so it is not asked for; the name is filled in.
    expect(within(dialog).queryByLabelText('As the variable')).toBeNull();
    expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe(
      'TAVILY_API_KEY',
    );
    await userEvent.type(within(dialog).getByLabelText('New key'), 'tvly-placeholder{Enter}');
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(calls().createOrgSecret).toHaveBeenCalledWith({
      body: { name: 'TAVILY_API_KEY', kind: 'other', value: 'tvly-placeholder' },
    });
    // The pack is given the name only.
    expect(sent()).toEqual([
      { op: 'setSecret', agent: 'writer', variable: 'TAVILY_API_KEY', secret: 'TAVILY_API_KEY' },
    ]);
  });

  it('chooses the key that fits by name, and never another one', async () => {
    open({ issues: [missing('TAVILY_API_KEY')], secrets: ['github-token', 'tavily-api-key'] });
    await userEvent.click(await screen.findByRole('button', { name: 'Give it the key' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Give it' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ variable: 'TAVILY_API_KEY', secret: 'tavily-api-key' });
    expect(calls().createOrgSecret).not.toHaveBeenCalled();
  });

  it('asks for a new key when none fits', async () => {
    open({ issues: [missing('TAVILY_API_KEY')], secrets: ['github-token'] });
    await userEvent.click(await screen.findByRole('button', { name: 'Give it the key' }));
    expect(await screen.findByLabelText('New key')).toBeTruthy();
  });

  it('does not save over a key that is already there', async () => {
    open({ issues: [missing('TAVILY_API_KEY')], secrets: ['github-token'] });
    await userEvent.click(await screen.findByRole('button', { name: 'Give it the key' }));
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'github-token');
    await userEvent.type(screen.getByLabelText('New key'), 'x{Enter}');
    expect(await screen.findByText(/There is already a key called github-token/)).toBeTruthy();
    expect(calls().createOrgSecret).not.toHaveBeenCalled();
  });

  it('gives an author, who may not add keys, the name only', async () => {
    (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({ ...me, roles: ['author'] });
    open({ issues: [missing('TAVILY_API_KEY')] });
    await userEvent.click(await screen.findByRole('button', { name: 'Give it the key' }));
    expect(await screen.findByText(/An administrator adds the key itself/)).toBeTruthy();
    expect(screen.queryByLabelText('New key')).toBeNull();
  });
});

describe('Studio: a tool added by hand', () => {
  async function byHand(over: object = {}) {
    open({ agent: over });
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add a tool' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Write one by hand' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add a tool' });
    await userEvent.type(within(dialog).getByLabelText('Name'), 'search');
    return dialog;
  }
  const add = () => userEvent.click(screen.getByRole('button', { name: 'Add tool' }));

  it('sends its key in a header of its own, and then asks for the key', async () => {
    const dialog = await byHand();
    await userEvent.type(within(dialog).getByLabelText('Address'), 'https://api.example.com/mcp');
    await userEvent.type(within(dialog).getByLabelText(/Key it needs/), 'SEARCH_API_KEY');
    await choose(userEvent, within(dialog).getByLabelText('How the key is sent'), 'Another header');
    await userEvent.type(within(dialog).getByLabelText('Header'), 'X-API-Key');
    expect(within(dialog).getByText('X-API-Key: SEARCH_API_KEY')).toBeTruthy();
    // Whether it asks is the person's to say: nothing is chosen for them.
    await add();
    expect(await within(dialog).findByText('Choose whether it asks')).toBeTruthy();
    expect(sent()).toEqual([]);
    await userEvent.click(within(dialog).getByRole('radio', { name: /It does not ask/ }));
    await add();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      op: 'setTool',
      agent: 'writer',
      name: 'search',
      approval: 'unattended',
      server: {
        url: 'https://api.example.com/mcp',
        headers: { 'X-API-Key': '${SEARCH_API_KEY}' },
        type: 'http',
      },
    });
    expect(await screen.findByRole('dialog', { name: 'Give it SEARCH_API_KEY' })).toBeTruthy();
  });

  it('gives a command its key as a variable, and says what an agent that cannot ask does', async () => {
    const dialog = await byHand({ backend: { id: 'a2a-codex', label: 'OpenAI Codex' } });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'It is a command to run' }));
    await userEvent.type(within(dialog).getByLabelText('Command'), 'npx');
    await userEvent.type(within(dialog).getByLabelText(/Key it needs/), 'SEARCH_API_KEY');
    expect(within(dialog).queryByLabelText('How the key is sent')).toBeNull();
    expect(
      within(dialog).getByText('OpenAI Codex uses a tool without asking a person'),
    ).toBeTruthy();
    await add();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({
      approval: 'unattended',
      server: { command: 'npx', env: { SEARCH_API_KEY: '${SEARCH_API_KEY}' } },
    });
  });

  it('keeps a key itself out of the pack, in the address and in the name field', async () => {
    const dialog = await byHand();
    await userEvent.type(
      within(dialog).getByLabelText('Address'),
      'https://mcp.example.com/mcp?exampleApiKey=abc123',
    );
    await userEvent.type(within(dialog).getByLabelText(/Key it needs/), 'tvly-abc');
    await add();
    expect(await within(dialog).findByText(/Take exampleApiKey out of the address/)).toBeTruthy();
    expect(within(dialog).getByText(/and not the key itself/)).toBeTruthy();
    expect(sent()).toEqual([]);
  });
});

describe('how a key is written for a tool at an address', () => {
  const url = 'https://a.example/mcp';
  it.each([
    [{ in: 'bearer' } as const, url, { url, headers: { Authorization: 'Bearer ${K}' } }],
    [{ in: 'header', name: 'X-Key' } as const, url, { url, headers: { 'X-Key': '${K}' } }],
    [
      { in: 'header', name: 'X-Key', prefix: 'Token ' } as const,
      url,
      { url, headers: { 'X-Key': 'Token ${K}' } },
    ],
    [{ in: 'query', name: 'k' } as const, url, { url: `${url}?k=\${K}` }],
    [{ in: 'query', name: 'k' } as const, `${url}?a=1`, { url: `${url}?a=1&k=\${K}` }],
    [{ in: 'query', name: 'k' } as const, `${url}#x`, { url: `${url}?k=\${K}#x` }],
  ])('%j on %s', (as, at, out) => {
    expect(addressWithKey(at, 'K', as)).toEqual(out);
  });

  it('knows an address with a key in it', () => {
    expect(keyInAddress('https://mcp.tavily.com/mcp/?tavilyApiKey=x')).toBe('tavilyApiKey');
    expect(keyInAddress('https://a.example/mcp?access_token=x')).toBe('access_token');
    expect(keyInAddress('https://a.example/mcp?mode=fast')).toBeUndefined();
    expect(keyInAddress('https://a.example/api-key/mcp')).toBeUndefined();
  });
});

describe('Studio: changing what an agent has', () => {
  const mcp = {
    search: {
      type: 'http',
      url: 'https://api.example.com/mcp',
      headers: { 'X-API-Key': '${SEARCH_API_KEY}' },
    },
    odd: { type: 'http', url: 'https://o.example/mcp', headers: { A: '${K}', B: 'plain' } },
  };
  async function openWith() {
    open({
      agent: {
        tools: [
          { name: 'search', runs: 'remote', target: 'https://api.example.com/mcp' },
          { name: 'odd', runs: 'remote', target: 'https://o.example/mcp' },
        ],
        secrets: [{ variable: 'SEARCH_API_KEY', secret: 'old-key' }],
      },
      secrets: ['old-key', 'new-key'],
      config: { claude: { allowedTools: ['mcp__search'] }, mcp },
    });
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
  }
  const pick = async (menu: string, item: string) => {
    await userEvent.click(await screen.findByRole('button', { name: menu }));
    await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  };

  it('opens a tool as it is and saves only what was changed', async () => {
    await openWith();
    await pick('More for search', 'Edit');
    const dialog = await screen.findByRole('dialog', { name: 'Edit search' });
    expect((within(dialog).getByLabelText('Header') as HTMLInputElement).value).toBe('X-API-Key');
    expect(within(dialog).getByRole('radio', { name: /It does not ask/ })).toHaveProperty(
      'ariaChecked',
      'true',
    );
    const address = within(dialog).getByLabelText('Address');
    await userEvent.clear(address);
    await userEvent.type(address, 'https://eu.example.com/mcp');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      op: 'setTool',
      agent: 'writer',
      name: 'search',
      approval: 'unattended',
      server: { ...mcp.search, url: 'https://eu.example.com/mcp' },
    });
  });

  it('takes the old entry away when the tool gets another name', async () => {
    await openWith();
    await pick('More for search', 'Edit');
    const dialog = await screen.findByRole('dialog', { name: 'Edit search' });
    await userEvent.type(within(dialog).getByLabelText('Name'), '2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()).toMatchObject([
      { op: 'removeTool', name: 'search' },
      { op: 'setTool', name: 'search2' },
    ]);
  });

  it('does not open a tool the form would lose a part of', async () => {
    await openWith();
    await pick('More for odd', 'Edit');
    expect(await screen.findByText('odd has settings the form cannot show')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('changes which key a variable is given', async () => {
    await openWith();
    await pick('More for SEARCH_API_KEY', 'Change');
    const dialog = await screen.findByRole('dialog', { name: 'Change SEARCH_API_KEY' });
    await choose(userEvent, within(dialog).getByLabelText('Key'), 'new-key');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Give it' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ variable: 'SEARCH_API_KEY', secret: 'new-key' });
  });
});

describe('a tool read back into its form', () => {
  const url = 'https://a.example/mcp';
  it.each([
    [{ in: 'bearer' } as const],
    [{ in: 'header', name: 'X-Key' } as const],
    [{ in: 'header', name: 'Authorization', prefix: 'Token ' } as const],
    [{ in: 'query', name: 'k' } as const],
  ])('gives back what was written: %j', (keyAs) => {
    for (const at of [url, `${url}?a=1`]) {
      const written = addressWithKey(at, 'K', keyAs);
      expect(readEntry({ type: 'http', ...written })).toMatchObject({
        url: at,
        keys: ['K'],
        keyAs,
      });
    }
  });

  it('reads the shapes the backends have, and a key that is first in the address', () => {
    const cmd = { at: 'command', command: 'npx', args: ['-y', 'p'], keys: ['K'] };
    const env = { K: '${K}' };
    expect(readEntry({ type: 'stdio', command: 'npx', args: ['-y', 'p'], env })).toMatchObject(cmd);
    expect(
      readEntry({ type: 'local', command: ['npx', '-y', 'p'], environment: env }),
    ).toMatchObject(cmd);
    expect(readEntry({ type: 'http', url: `${url}?k=\${K}&a=1` })).toMatchObject({
      url: `${url}?a=1`,
    });
  });

  it('gives nothing for what the form cannot hold', () => {
    for (const entry of [
      { type: 'http', url, headers: { A: 'plain' } },
      { type: 'http', url, headers: { A: '${K}', B: '${L}' } },
      { type: 'http', url: 'https://${HOST}/mcp' },
      { type: 'stdio', command: 'npx', env: { K: '${OTHER}' } },
      { type: 'stdio', command: 'npx', env: { MODE: 'fast' } },
      { type: 'stdio', command: 'npx', startupTimeoutSec: 5 },
      undefined,
    ])
      expect(readEntry(entry), JSON.stringify(entry)).toBeUndefined();
  });
});
