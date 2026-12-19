import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StudioDocument, StudioOptions } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const ID = 'h-abc123abc123';
const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const URL = 'https://github.com/acme/krama-home.git';

const push = (over: Record<string, unknown> = {}) => ({ state: 'pushed', ahead: 0, ...over });
const write = (over: Record<string, unknown> = {}) => ({
  repository: 'main',
  url: URL,
  dir: 'agents/letters/a2a-claude',
  sha: NEW,
  committed: true,
  push: push(),
  ...over,
});
const gitHome = (
  repositories: unknown[] = [
    { name: 'main', url: URL, branch: 'main', default: true, push: push() },
  ],
) => ({
  repositories,
  canEdit: true,
});

const homeAgent = (over: Record<string, unknown> = {}) => ({
  id: ID,
  repository: 'main',
  url: URL,
  dir: 'agents/letters/a2a-claude',
  name: 'letters',
  backend: 'a2a-claude',
  sha: NEW,
  source: `${URL}@${NEW}#agents/letters/a2a-claude`,
  description: 'Writes letters',
  model: 'sonnet',
  instructions: { where: 'inline', text: 'Be kind.' },
  config: { description: 'Writes letters', model: 'sonnet' },
  files: ['config.json'],
  uses: [],
  activeRuns: 0,
  ...over,
});

const catalogueAgent = () => ({
  id: ID,
  name: 'Letter writer',
  purpose: 'Writes letters',
  description: 'Writes letters.',
  purposes: [],
  origin: 'home',
  kind: 'independent',
  status: 'allowed',
  version: '1',
  backends: ['a2a-claude'],
  tools: [],
  secrets: [],
  cost: { level: 'low' },
  risk: 'read',
  riskNote: '',
  source: { kind: 'git', git: `${URL}@${NEW}#agents/letters/a2a-claude` },
  places: [],
  usedBy: [],
  usesTracked: true,
});

const diff = (over: Record<string, unknown> = {}) => ({
  from: OLD,
  to: NEW,
  files: [{ path: 'config.json', status: 'modified' }],
  patch: '--- a/config.json\n+++ b/config.json\n-"Be kind."\n+"Be brief."',
  truncated: false,
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
  Object.assign(apiMock.api as object, {
    getGitHome: vi.fn().mockResolvedValue(gitHome()),
    getCatalogueAgent: vi.fn().mockResolvedValue(catalogueAgent()),
    getGitHomeAgent: vi.fn().mockResolvedValue(homeAgent()),
    editGitHomeAgent: vi.fn(),
    updateGitHomeAgentUses: vi.fn(),
    removeGitHomeAgent: vi.fn(),
  });
});

describe('Agent catalogue: an agent kept in the git home', () => {
  it('asks the git home only for an agent that is kept there', async () => {
    calls().getCatalogueAgent!.mockResolvedValue({ ...catalogueAgent(), origin: 'reviewed' });
    renderApp(`/agent-catalogue/${ID}`);
    await screen.findByRole('heading', { name: 'Letter writer' });
    expect(calls().getGitHomeAgent).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
  });

  it('reviews the change first, then commits and pushes, and says when it will try again', async () => {
    const nextAt = new Date(Date.now() + 5 * 60_000).toISOString();
    calls().editGitHomeAgent!.mockImplementation(
      async ({ body }: { body: { preview?: boolean } }) =>
        body.preview
          ? { agent: homeAgent(), diff: diff() }
          : {
              agent: homeAgent(),
              diff: diff(),
              write: write({
                push: push({
                  state: 'push_failed',
                  ahead: 1,
                  reason: 'Could not reach it.',
                  retry: { attempts: 1, max: 5, nextAt, stopped: false },
                }),
              }),
            },
    );
    renderApp(`/agent-catalogue/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change letters' });
    const text = within(dialog).getByRole('textbox', { name: 'Instructions' });
    await userEvent.clear(text);
    await userEvent.type(text, 'Be brief.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review the change' }));

    const review = await screen.findByRole('dialog', { name: 'Review the change' });
    expect(calls().editGitHomeAgent).toHaveBeenCalledTimes(1);
    expect(calls().editGitHomeAgent).toHaveBeenCalledWith({
      params: { id: ID },
      body: { expectedSha: NEW, instructions: 'Be brief.', preview: true },
    });
    expect(within(review).getByText('config.json')).toBeTruthy();
    // The patch is one tap away, in a box of its own.
    const patch = within(review).getByText(/\+"Be brief\."/);
    expect(patch.tagName).toBe('PRE');
    expect(patch.closest('[inert]')).not.toBeNull();
    await userEvent.click(within(review).getByRole('button', { name: 'Show the exact change' }));
    expect(patch.closest('[inert]')).toBeNull();

    await userEvent.click(within(review).getByRole('button', { name: 'Commit and push' }));
    expect(await screen.findByText('Committed to the git home')).toBeTruthy();
    expect(calls().editGitHomeAgent).toHaveBeenLastCalledWith({
      params: { id: ID },
      body: { expectedSha: NEW, instructions: 'Be brief.' },
    });
    expect(screen.getByText('Push failed')).toBeTruthy();
    expect(screen.getByText(/^Krama will try again by itself at \d{1,2}[:.]\d{2}/)).toBeTruthy();
    // The count is in the detail, under Why.
    await userEvent.click(screen.getByRole('button', { name: 'Why' }));
    expect(screen.getByText('Try 1 of 5.')).toBeTruthy();
  });

  it('says so when nothing was changed, and checks config.json before sending it', async () => {
    renderApp(`/agent-catalogue/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change letters' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review the change' }));
    expect(await within(dialog).findByText('You have not changed anything yet.')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'More options' }));
    const json = within(dialog).getByRole('textbox', { name: 'Edit config.json' });
    await userEvent.clear(json);
    await userEvent.type(json, 'not json');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review the change' }));
    expect(await within(dialog).findByText(/is not valid JSON/)).toBeTruthy();
    expect(calls().editGitHomeAgent).not.toHaveBeenCalled();
  });

  it('sends the whole config.json when it is edited', async () => {
    calls().editGitHomeAgent!.mockResolvedValue({ agent: homeAgent(), diff: diff() });
    renderApp(`/agent-catalogue/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change letters' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'More options' }));
    const json = within(dialog).getByRole('textbox', { name: 'Edit config.json' });
    await userEvent.clear(json);
    await userEvent.paste('{"description":"Writes letters","model":"opus"}');
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Commit message/ }),
      'Use opus',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review the change' }));
    await waitFor(() =>
      expect(calls().editGitHomeAgent).toHaveBeenCalledWith({
        params: { id: ID },
        body: {
          expectedSha: NEW,
          config: { description: 'Writes letters', model: 'opus' },
          message: 'Use opus',
          preview: true,
        },
      }),
    );
  });

  it('says to open it again when someone changed the agent meanwhile', async () => {
    calls().editGitHomeAgent!.mockRejectedValue(new ApiError('changed', 412));
    renderApp(`/agent-catalogue/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Change letters' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Description' }), ' a lot');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Review the change' }));
    expect(
      await within(dialog).findByText(
        'Someone changed this agent since you opened it. Close and open it again.',
      ),
    ).toBeTruthy();
  });

  describe('packs that use it', () => {
    const uses = [
      { where: 'studio', pack: 'one', agent: 'writer', ref: OLD, behind: true, canUpdate: true },
      { where: 'studio', pack: 'two', agent: 'writer', ref: OLD, behind: true, canUpdate: true },
      { where: 'studio', pack: 'three', agent: 'writer', ref: NEW, behind: false, canUpdate: true },
    ];

    it('previews the update, then moves the packs and says which did not move', async () => {
      calls().getGitHomeAgent!.mockResolvedValue(homeAgent({ uses }));
      const skipped = [
        {
          where: 'installed',
          pack: 'team',
          agent: 'writer',
          reason: 'It is installed. Update it with a new version of the pack.',
        },
      ];
      calls().updateGitHomeAgentUses!.mockImplementation(
        async ({ body }: { body: { preview?: boolean } }) => ({
          to: NEW,
          diffs: [diff()],
          updated: [
            {
              pack: 'one',
              agent: 'writer',
              from: OLD,
              to: NEW,
              ...(body.preview ? {} : { saved: 'abc' }),
            },
            { pack: 'two', agent: 'writer', from: OLD, to: NEW },
          ],
          skipped,
        }),
      );
      renderApp(`/agent-catalogue/${ID}`);
      expect(await screen.findByText('Up to date')).toBeTruthy();
      expect(screen.getAllByText('Update available')).toHaveLength(2);
      // The commit each pack uses is for Details.
      for (const sha of screen.getAllByText('11111111'))
        expect(sha.closest('[inert]')).not.toBeNull();
      await userEvent.click(await screen.findByRole('button', { name: 'Update 2 packs' }));

      const dialog = await screen.findByRole('dialog', { name: 'Update to the newest version' });
      expect(calls().updateGitHomeAgentUses).toHaveBeenCalledWith({
        params: { id: ID },
        body: { preview: true },
      });
      expect(
        await within(dialog).findByText('2 packs will move to the newest version:'),
      ).toBeTruthy();
      expect(within(dialog).getByText(/It is installed/)).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: 'Show the exact change' })).toBeTruthy();
      expect(calls().updateGitHomeAgentUses).toHaveBeenCalledTimes(1);

      await userEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
      expect(await screen.findByText('2 packs moved to the newest version')).toBeTruthy();
      expect(calls().updateGitHomeAgentUses).toHaveBeenLastCalledWith({
        params: { id: ID },
        body: { to: NEW },
      });
      expect(screen.getByText('Not moved')).toBeTruthy();
    });

    it('offers no update when every pack is up to date', async () => {
      calls().getGitHomeAgent!.mockResolvedValue(homeAgent({ uses: [uses[2]] }));
      renderApp(`/agent-catalogue/${ID}`);
      expect(await screen.findByText('Up to date')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Update/ })).toBeNull();
    });
  });

  describe('removing it from the git home', () => {
    it('is disabled, with the words, while something uses it', async () => {
      calls().getGitHomeAgent!.mockResolvedValue(
        homeAgent({ removeBlocked: 'The pack one uses it. Move that pack first.' }),
      );
      renderApp(`/agent-catalogue/${ID}`);
      await userEvent.click(await screen.findByRole('button', { name: 'More options' }));
      expect(screen.getByText('The pack one uses it. Move that pack first.')).toBeTruthy();
      const button = screen.getByRole('button', { name: 'Remove from the git home' });
      expect((button as HTMLButtonElement).disabled).toBe(true);
    });

    it('asks, removes, and shows the push and the way back', async () => {
      calls().removeGitHomeAgent!.mockResolvedValue(
        write({ push: push({ state: 'committed_not_pushed', ahead: 1 }) }),
      );
      renderApp(`/agent-catalogue/${ID}`);
      await userEvent.click(await screen.findByRole('button', { name: 'More options' }));
      await userEvent.click(screen.getByRole('button', { name: 'Remove from the git home' }));
      const dialog = screen.getByRole('alertdialog');
      expect(calls().removeGitHomeAgent).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
      expect(await screen.findByText('letters is taken out of the git home.')).toBeTruthy();
      expect(calls().removeGitHomeAgent).toHaveBeenCalledWith({ params: { id: ID } });
      expect(screen.getByText('Not pushed yet')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Back to the catalogue' })).toBeTruthy();
    });

    it('shows a refusal in the dialog', async () => {
      calls().removeGitHomeAgent!.mockRejectedValue(new ApiError('A pack uses it.', 409));
      renderApp(`/agent-catalogue/${ID}`);
      await userEvent.click(await screen.findByRole('button', { name: 'More options' }));
      await userEvent.click(screen.getByRole('button', { name: 'Remove from the git home' }));
      const dialog = screen.getByRole('alertdialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
      expect(await within(dialog).findByText('A pack uses it.')).toBeTruthy();
    });
  });
});

// ---- The Studio page of an agent taken from git ----------------------------------------------------------------------

const outlineAgent = (over: Record<string, unknown> = {}) => ({
  id: 'writer',
  role: 'Writer',
  description: 'Writes the draft',
  kind: 'git',
  lead: false,
  tools: [],
  skills: [],
  secrets: [],
  calls: [],
  calledBy: ['lead'],
  depth: 1,
  source: `${URL}@${OLD}#agents/letters/a2a-claude`,
  ...over,
});
const documentOf = (agents: unknown[]) =>
  ({
    outline: { lead: 'lead', agents, levels: [], steps: [], stops: [], inputs: [] },
    files: [],
    text: '',
    issues: [],
    sources: {},
  }) as unknown as StudioDocument;
const optionsOf = () =>
  ({
    backends: [],
    pool: [],
    secrets: [],
    packs: [],
    may: { edit: true, publish: true, allow: true },
  }) as unknown as StudioOptions;

describe('Studio: an agent taken from git', () => {
  const home = (over: Record<string, unknown> = {}) => ({
    agent: ID,
    repository: 'main',
    newest: NEW,
    behind: false,
    ...over,
  });
  async function open(agent: Record<string, unknown>) {
    const doc = documentOf([
      { ...outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0, kind: 'own' }) },
      agent,
    ]);
    calls().getStudioDocument = vi.fn().mockResolvedValue(doc);
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    calls().changeStudioPack = vi.fn().mockResolvedValue({ document: doc, home: [write()] });
    renderApp('/studio/p/demo/agent/writer');
    await screen.findByRole('heading', { name: 'Writer' });
  }

  it('says where to change it, with a link, and nothing about updating when it is current', async () => {
    await open(outlineAgent({ home: home() }));
    expect(
      await screen.findByText(
        'This agent is kept in your git home. Change it there; this pack keeps the version it uses until you update it.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Change it' }).getAttribute('href')).toBe(
      `/agent-catalogue/${ID}`,
    );
    expect(screen.queryByText('A newer version of this agent is in the git home.')).toBeNull();
    // The instructions and the model point to the git home, not only to "its git repository".
    expect(screen.getAllByRole('link', { name: 'Change it in the git home' })).toHaveLength(2);
  });

  it('shows a banner when a newer version is there, and updates this pack only', async () => {
    calls().updateGitHomeAgentUses = vi.fn().mockImplementation(async () => ({
      to: NEW,
      diffs: [diff()],
      updated: [{ pack: 'demo', agent: 'writer', from: OLD, to: NEW }],
      skipped: [],
    }));
    await open(outlineAgent({ home: home({ behind: true }) }));
    expect(
      await screen.findByText('A newer version of this agent is in the git home.'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Update' }));
    const dialog = await screen.findByRole('dialog', { name: 'Update to the newest version' });
    await within(dialog).findByText('1 pack will move to the newest version:');
    expect(calls().updateGitHomeAgentUses).toHaveBeenCalledWith({
      params: { id: ID },
      body: { uses: [{ pack: 'demo', agent: 'writer' }], preview: true },
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    expect(await screen.findByText('1 pack moved to the newest version')).toBeTruthy();
    expect(calls().updateGitHomeAgentUses).toHaveBeenLastCalledWith({
      params: { id: ID },
      body: { uses: [{ pack: 'demo', agent: 'writer' }], to: NEW },
    });
  });

  it('brings the agent into the pack after asking, with the change sent', async () => {
    await open(outlineAgent({ home: home() }));
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Bring it into this pack' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/The agent stays where it is, for other packs\./)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Bring it in' }));
    await waitFor(() => expect(calls().changeStudioPack).toHaveBeenCalled());
    expect(calls().changeStudioPack!.mock.calls[0]![0].body.changes).toEqual([
      { op: 'bringIntoPack', agent: 'writer' },
    ]);
  });

  it('shows why it could not be brought in, in the dialog', async () => {
    await open(outlineAgent({ home: home() }));
    calls().changeStudioPack!.mockRejectedValue(
      new ApiError('It reads a file outside the pack.', 422),
    );
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Bring it into this pack' }));
    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Bring it in' }));
    expect(await within(dialog).findByText('It reads a file outside the pack.')).toBeTruthy();
  });

  it('offers an editable copy of an agent that is not kept in the git home', async () => {
    await open(outlineAgent());
    expect(screen.queryByText(/is kept in your git home/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Make an editable copy' }));
    const dialog = await screen.findByRole('dialog', { name: 'Make an editable copy of Writer?' });
    expect(
      within(dialog).getByText(
        'A copy of this agent is kept in your git home, where you can change it.',
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByText('This pack then uses the copy; the original is not changed.'),
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make a copy' }));
    expect(await screen.findByText('Saved to the git home')).toBeTruthy();
    expect(calls().changeStudioPack!.mock.calls[0]![0].body.changes).toEqual([
      { op: 'makeIndependent', agent: 'writer' },
    ]);
  });

  it('disables the copy with the reason when there is no git home', async () => {
    calls().getGitHome!.mockResolvedValue(gitHome([]));
    await open(outlineAgent());
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    const button = await screen.findByRole('button', { name: 'Make an editable copy' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByText(/An administrator sets up the/)).toBeTruthy();
  });
});
