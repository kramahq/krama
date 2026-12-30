import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BackendModels, StudioDocument, StudioOptions } from '@kramahq/contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { autoLabel, canAskAgain, isListed, modelLabel, modelsNote } from '@/lib/models';
import { apiMock, resetApi } from './api-mock';
import { choose, optionsOf } from './choose';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const server = { id: 'rnr_server', name: 'This server', kind: 'server' as const };
const listed = (over: Partial<BackendModels> = {}): BackendModels => ({
  backend: 'a2a-claude',
  source: 'provider',
  models: [
    { id: 'sonnet', name: 'Sonnet 9', resolvesTo: 'claude-sonnet-9', machines: ['rnr_server'] },
    { id: 'claude-opus-8', name: 'Opus 8', machines: ['rnr_server'] },
  ],
  auto: { model: 'claude-sonnet-9' },
  machines: [{ ...server, at: new Date().toISOString() }],
  ...over,
});
const without = (code: string, message: string): BackendModels => ({
  backend: 'a2a-claude',
  source: 'suggested',
  models: [{ id: 'opus', machines: [] }],
  auto: {},
  machines: [{ ...server, problem: { code, message } }],
});

/** The page of an agent on Claude in the Studio, with this model. */
async function show(model: string) {
  const agent = {
    id: 'writer',
    role: 'Writer',
    description: 'Writes the draft',
    kind: 'own',
    lead: false,
    backend: { id: 'a2a-claude', label: 'Claude' },
    model,
    tools: [],
    skills: [],
    secrets: [],
    calls: [],
    calledBy: ['lead'],
    depth: 1,
  };
  const document = {
    outline: { lead: 'lead', agents: [agent], levels: [], steps: [], stops: [], inputs: [] },
    files: [],
    text: '',
    issues: [],
    manifest: { agents: { writer: { config: {} } } },
    sources: {},
  } as unknown as StudioDocument;
  calls().getStudioDocument = vi.fn().mockResolvedValue(document);
  calls().getStudioOptions = vi.fn().mockResolvedValue({
    backends: [
      { id: 'a2a-claude', label: 'Claude', models: ['auto', 'opus'], canLead: true, allowed: true },
    ],
    pool: [],
    secrets: [],
    packs: [],
    may: { edit: true, publish: true, allow: true },
  } as unknown as StudioOptions);
  calls().changeStudioPack = vi.fn().mockResolvedValue({ document });
  calls().getGitHome = vi.fn().mockResolvedValue({ repositories: [], canEdit: true });
  calls().listTools = vi.fn().mockResolvedValue({ items: [], total: 0 });
  renderApp('/studio/p/demo/agent/writer');
  return screen.findByRole('combobox', { name: 'Model' });
}
const sent = () =>
  calls().changeStudioPack!.mock.calls.flatMap(
    ([a]) => (a as { body: { changes: object[] } }).body.changes,
  );

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('choosing a model', () => {
  it('offers what the provider lists now, and says what automatic is', async () => {
    calls().getBackendModels = vi.fn().mockResolvedValue(listed());
    const select = await show('auto');
    await screen.findByText(/^Listed by Claude/);
    expect(select.textContent).toContain('Automatic');
    await choose(userEvent, select, 'Opus 8 (claude-opus-8)');
    await waitFor(() =>
      expect(sent()).toEqual([{ op: 'setModel', agent: 'writer', model: 'claude-opus-8' }]),
    );
  });

  it('asks the provider again, and shows what it says then', async () => {
    calls().getBackendModels = vi.fn().mockResolvedValue(listed());
    calls().refreshBackendModels = vi
      .fn()
      .mockResolvedValue(listed({ models: [{ id: 'claude-new-1', machines: ['rnr_server'] }] }));
    const select = await show('auto');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Ask Claude for its models again' }),
    );
    await waitFor(() =>
      expect(calls().refreshBackendModels).toHaveBeenCalledWith({ params: { id: 'a2a-claude' } }),
    );
    await waitFor(() => expect(screen.queryByText(/^Asking Claude/)).toBeNull());
    expect(await optionsOf(userEvent, select)).toContain('claude-new-1');
  });

  it('keeps a model that is not in the list, and says so', async () => {
    calls().getBackendModels = vi.fn().mockResolvedValue(listed());
    const select = await show('claude-opus-3');
    await screen.findByText(/^Listed by Claude/);
    expect(select.textContent).toContain('claude-opus-3 (not in the list of Claude)');
  });

  it('says why there is no list, and where that is put right', async () => {
    calls().getBackendModels = vi
      .fn()
      .mockResolvedValue(without('signed-out', 'Claude is not signed in on this machine.'));
    await show('auto');
    expect(await screen.findByText('Claude is not signed in on this machine.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open System health' }).getAttribute('href')).toContain(
      '/health',
    );
  });

  it('works while the server cannot be asked: any model can be named', async () => {
    calls().getBackendModels = vi.fn().mockRejectedValue(new Error('offline'));
    const select = await show('auto');
    await choose(userEvent, select, 'Another model…');
    expect(screen.getByLabelText('Name of the model')).toBeTruthy();
  });
});

describe('the words for a model', () => {
  const one = listed();
  it('are the provider’s name, and the name to write where that says something else', () => {
    const label = (m: Partial<BackendModels['models'][number]>) =>
      modelLabel({ id: 'x', machines: ['rnr_server'], ...m }, one);
    expect(label({ id: 'gpt-9-sol', name: 'GPT-9 Sol' })).toBe('GPT-9 Sol');
    expect(label({ id: 'claude-opus-8', name: 'Opus 8' })).toBe('Opus 8 (claude-opus-8)');
    expect(label({ id: 'opencode/pickle' })).toBe('opencode/pickle');
    expect(label(one.models[0]!)).toBe('Sonnet, always the newest (now Sonnet 9)');
    // An account with a key gets the bare name, which says nothing about today.
    expect(label({ id: 'opus', name: 'Opus', resolvesTo: 'claude-opus-9' })).toBe(
      'Opus, always the newest (now claude-opus-9)',
    );
  });

  it('say where a model is when the machines differ', () => {
    const at = new Date().toISOString();
    const two = listed({
      machines: [
        { ...server, at },
        { id: 'rnr_mac', name: 'MacBook', kind: 'connected', at },
      ],
    });
    expect(modelLabel({ id: 'a', machines: ['rnr_mac'] }, two)).toBe('a, only on MacBook');
    expect(modelLabel({ id: 'a', machines: ['rnr_server', 'rnr_mac'] }, two)).toBe('a');
    expect(modelsNote(two, 'Claude').text).toMatch(/on this server and MacBook/);
  });

  it('name what automatic is today, when the provider says', () => {
    expect(autoLabel(listed({ auto: { model: 'claude-opus-8' } }), 'Claude')).toBe(
      'Automatic (now Opus 8)',
    );
    expect(autoLabel(listed(), 'Claude')).toBe('Automatic (now Sonnet 9)');
    expect(autoLabel(listed({ auto: {} }), 'Claude')).toBe('Automatic: Claude chooses');
    expect(autoLabel(undefined, 'Claude')).toBe('Automatic: Claude chooses');
  });

  it('know a model by what a moving name stands for', () => {
    for (const m of ['sonnet', 'claude-sonnet-9', 'sonnet[1m]'])
      expect(isListed(one, m)).toBe(true);
    expect(isListed(one, 'claude-opus-3')).toBe(false);
  });

  it('say when the list could not be renewed, and do not offer to ask one who has none', () => {
    const problem = { code: 'failed', message: 'No network.' };
    const stale = listed({ machines: [{ ...server, at: new Date().toISOString(), problem }] });
    expect(modelsNote(stale, 'Claude').text).toMatch(/could not be asked again: No network\.$/);
    expect(canAskAgain(stale)).toBe(true);
    expect(canAskAgain(without('unsupported', 'It has no list.'))).toBe(false);
  });
});
