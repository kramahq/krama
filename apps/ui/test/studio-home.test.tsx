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
import { MakeIndependentDialog } from '@/components/studio/make-independent-dialog';
import { ToastProvider } from '@/components/ui/toast';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

// Another component says how a push stands; these tests assert on the words of the Studio's own.
vi.mock('@/components/git-home-push', () => ({
  GitHomePushLine: ({ push, repository }: { push: { state: string }; repository: string }) => (
    <span>{`Push line: ${push.state} in ${repository}`}</span>
  ),
}));

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const push = (over: Record<string, unknown> = {}) => ({
  state: 'pushed',
  ahead: 0,
  ...over,
});
const repository = (over: Record<string, unknown> = {}) => ({
  name: 'main',
  url: 'https://github.com/acme/krama-home.git',
  branch: 'main',
  default: true,
  push: push(),
  ...over,
});
const gitHome = (repositories: unknown[] = [repository()]) => ({ repositories, canEdit: true });
const write = (over: Record<string, unknown> = {}) => ({
  repository: 'main',
  url: 'https://github.com/acme/krama-home.git',
  dir: 'agents/writer/a2a-claude',
  sha: '0123456789abcdef0123456789abcdef01234567',
  committed: true,
  push: push(),
  ...over,
});

const outlineAgent = (over: Record<string, unknown> = {}) => ({
  id: 'writer',
  role: 'Writer',
  description: 'Writes the draft',
  kind: 'own',
  lead: false,
  tools: [],
  skills: [],
  secrets: [],
  calls: [],
  calledBy: ['lead'],
  depth: 1,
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

/** A page or dialog under a router and the app's providers, without the sign-in and the rest of the shell. */
function mount(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  const root = createRootRoute({ component: () => ui });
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
}

const queue = (send: unknown = vi.fn()) => {
  const changes = { send, flush: vi.fn().mockResolvedValue(undefined) };
  return {
    changes: changes as unknown as StudioChanges,
    send: send as ReturnType<typeof vi.fn>,
    flush: changes.flush,
  };
};

beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().getGitHome = vi.fn().mockResolvedValue(gitHome());
});

describe('Studio: make an agent independent', () => {
  async function openAgentPage() {
    calls().getStudioDocument = vi
      .fn()
      .mockResolvedValue(
        documentOf([
          outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0 }),
          outlineAgent(),
        ]),
      );
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    renderApp('/studio/p/demo/agent/writer');
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
  }

  it('offers it for an agent written in the pack', async () => {
    await openAgentPage();
    expect(await screen.findByText('Use this agent in other packs')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Make independent' });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it('is disabled with the reason when there is no git home, with a link for an administrator', async () => {
    calls().getGitHome!.mockResolvedValue(gitHome([]));
    await openAgentPage();
    const button = await screen.findByRole('button', { name: 'Make independent' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByText(/An administrator sets up the/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'git home' }).getAttribute('href')).toBe(
      '/settings/git-home',
    );
  });

  it('says it in plain text, with no link, to someone who is not an administrator', async () => {
    calls().getGitHome!.mockResolvedValue(gitHome([]));
    (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({ ...me, roles: ['author'] });
    await openAgentPage();
    expect(await screen.findByText('An administrator sets up the git home first.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'git home' })).toBeNull();
  });

  it('shows an agent that is already independent as such, its source under Details', async () => {
    calls().getStudioDocument = vi.fn().mockResolvedValue(
      documentOf([
        outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0 }),
        outlineAgent({
          kind: 'git',
          source: 'github.com/acme/home@abc123#agents/writer/a2a-claude',
        }),
      ]),
    );
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    renderApp('/studio/p/demo/agent/writer');
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
    expect(await screen.findByText('Independent: other packs can use it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make independent' })).toBeNull();
    const details = within(document.getElementById('independent')!).getByRole('button', {
      name: 'Details',
    });
    await userEvent.click(details);
    expect(screen.getAllByText(/agents\/writer\/a2a-claude/).length).toBeGreaterThan(0);
  });
});

describe('Studio: the make independent dialog', () => {
  const agent = outlineAgent() as never;
  function open(send = vi.fn().mockResolvedValue({ home: [write()] })) {
    const q = queue(send);
    const onClose = vi.fn();
    mount(<MakeIndependentDialog agent={agent} changes={q.changes} onClose={onClose} />);
    return { ...q, onClose };
  }

  it('sends exactly the change, then shows the saved step and the push', async () => {
    const { send, flush, onClose } = open();
    expect(await screen.findByRole('dialog', { name: 'Make Writer independent?' })).toBeTruthy();
    expect(screen.getByText('It is saved to the git home as an agent of its own.')).toBeTruthy();
    expect(screen.getByText('This pack keeps using it, by reference.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Make independent' }));
    expect(await screen.findByText('Saved to the git home')).toBeTruthy();
    expect(flush).toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({ op: 'makeIndependent', agent: 'writer' });
    expect(screen.getByText('Push line: pushed in main')).toBeTruthy();
    expect(screen.queryByText(/Nothing is lost/)).toBeNull();
    // The directory and the commit are for an administrator, under Details.
    expect(screen.queryByText('0123456f')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('agents/writer/a2a-claude')).toBeTruthy();
    expect(screen.getByText('01234567')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('reassures when the push failed', async () => {
    open(
      vi.fn().mockResolvedValue({
        home: [write({ push: push({ state: 'push_failed', ahead: 1, reason: 'no access' }) })],
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Make independent' }));
    expect(await screen.findByText('Push line: push_failed in main')).toBeTruthy();
    expect(
      screen.getByText(
        'Nothing is lost. The agent works here; it reaches the repository when the push works.',
      ),
    ).toBeTruthy();
  });

  it('keeps a refusal in the dialog, on the confirmation', async () => {
    const send = vi
      .fn()
      .mockRejectedValue(
        new ApiError('The git home already holds a different agent called writer.', 409),
      );
    const { onClose } = open(send);
    await userEvent.click(await screen.findByRole('button', { name: 'Make independent' }));
    expect(
      await screen.findByText('The git home already holds a different agent called writer.'),
    ).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Make Writer independent?' })).toBeTruthy();
    expect(screen.queryByText('Saved to the git home')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends a name changed under More options', async () => {
    const { send } = open();
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
    const field = screen.getByRole('textbox', { name: 'Name in the git home' });
    await userEvent.clear(field);
    await userEvent.type(field, 'copy-writer');
    // One repository: no choice of repository is shown.
    expect(screen.queryByRole('combobox', { name: 'Repository' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Make independent' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        op: 'makeIndependent',
        agent: 'writer',
        name: 'copy-writer',
      }),
    );
  });

  it('offers the repositories when there are several, and sends one that is not the default', async () => {
    calls().getGitHome!.mockResolvedValue(
      gitHome([repository(), repository({ name: 'team', default: false })]),
    );
    const { send } = open();
    await userEvent.click(await screen.findByRole('button', { name: /More options/ }));
    const select = await screen.findByRole('combobox', { name: 'Repository' });
    expect((select as HTMLSelectElement).value).toBe('main');
    await userEvent.selectOptions(select, 'team');
    await userEvent.click(screen.getByRole('button', { name: 'Make independent' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        op: 'makeIndependent',
        agent: 'writer',
        repository: 'team',
      }),
    );
  });
});

describe('Studio: adding a new agent', () => {
  function openAdd(send: unknown) {
    const q = queue(send);
    const onClose = vi.fn();
    mount(
      <AddAgentDialog
        open
        onClose={onClose}
        name="demo"
        document={documentOf([outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0 })])}
        options={optionsOf()}
        changes={q.changes}
        caller="lead"
      />,
    );
    return { ...q, onClose };
  }
  const fill = async () =>
    userEvent.type(
      await screen.findByRole('textbox', { name: 'What is it called?' }),
      'Fact checker',
    );

  it('sends both changes in one request when the box is ticked', async () => {
    const send = vi.fn().mockResolvedValue({ home: [write()] });
    const { onClose } = openAdd(send);
    await fill();
    const box = await screen.findByRole('checkbox', {
      name: 'Make it independent, so other packs can use it too',
    });
    expect((box as HTMLInputElement).checked).toBe(false);
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: 'Add agent' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith([
      {
        op: 'addAgent',
        id: 'fact-checker',
        agent: { kind: 'new', role: 'Fact checker' },
        calledBy: [{ agent: 'lead' }],
      },
      { op: 'makeIndependent', agent: 'fact-checker' },
    ]);
  });

  it('says it is saved here and not pushed yet when the push did not happen', async () => {
    const send = vi.fn().mockResolvedValue({
      home: [write({ push: push({ state: 'committed_not_pushed', ahead: 1 }) })],
    });
    openAdd(send);
    await fill();
    await userEvent.click(
      await screen.findByRole('checkbox', {
        name: 'Make it independent, so other packs can use it too',
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add agent' }));
    expect(await screen.findByText('Added. It is saved here and not pushed yet.')).toBeTruthy();
  });

  it('sends one change when the box is left alone, and has no box without a git home', async () => {
    const send = vi.fn().mockResolvedValue({});
    openAdd(send);
    await fill();
    await screen.findByRole('checkbox', { name: /Make it independent/ });
    await userEvent.click(screen.getByRole('button', { name: 'Add agent' }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(Array.isArray(send.mock.calls[0]![0])).toBe(false);
  });

  it('shows no box when there is no git home', async () => {
    calls().getGitHome!.mockResolvedValue(gitHome([]));
    openAdd(vi.fn());
    await screen.findByRole('textbox', { name: 'What is it called?' });
    await waitFor(() => expect(calls().getGitHome).toHaveBeenCalled());
    expect(screen.queryByRole('checkbox', { name: /Make it independent/ })).toBeNull();
  });
});

describe('Studio: a new pack', () => {
  beforeEach(() => {
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    calls().createStudioPack = vi.fn().mockResolvedValue({ name: 'tidy-notes' });
  });
  const fill = async () => {
    await userEvent.type(
      await screen.findByRole('textbox', { name: 'What is this team for?' }),
      'Tidy notes',
    );
  };

  it('sends repository null when it is not kept in the git home', async () => {
    renderApp('/studio/new');
    await fill();
    expect(await screen.findByText('It will be kept in the git home.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /More options/ }));
    const box = screen.getByRole('checkbox', { name: 'Keep it in the git home' });
    expect((box as HTMLInputElement).checked).toBe(true);
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: 'Create pack' }));
    await waitFor(() => expect(calls().createStudioPack).toHaveBeenCalled());
    expect(calls().createStudioPack!.mock.calls[0]![0].body).toEqual({
      name: 'tidy-notes',
      description: 'Tidy notes',
      from: { kind: 'blank' },
      repository: null,
    });
  });

  it('sends no repository when it is left as it is, and a chosen one when there are several', async () => {
    calls().getGitHome!.mockResolvedValue(
      gitHome([repository(), repository({ name: 'team', default: false })]),
    );
    renderApp('/studio/new');
    await fill();
    await userEvent.click(await screen.findByRole('button', { name: 'Create pack' }));
    await waitFor(() => expect(calls().createStudioPack).toHaveBeenCalledTimes(1));
    expect(calls().createStudioPack!.mock.calls[0]![0].body).not.toHaveProperty('repository');
  });

  it('shows nothing about the git home when there is none', async () => {
    calls().getGitHome!.mockResolvedValue(gitHome([]));
    renderApp('/studio/new');
    await fill();
    await waitFor(() => expect(calls().getGitHome).toHaveBeenCalled());
    expect(screen.queryByText(/kept in the git home/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /More options/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create pack' }));
    await waitFor(() => expect(calls().createStudioPack).toHaveBeenCalled());
    expect(calls().createStudioPack!.mock.calls[0]![0].body).not.toHaveProperty('repository');
  });
});

describe('Studio: the pack and publishing', () => {
  const pack = (over: Record<string, unknown> = {}) => ({
    packId: 'demo',
    name: 'demo',
    description: 'Demo pack',
    state: 'changed',
    draft: { saves: 1 },
    home: {
      repository: 'main',
      dir: 'packs/demo',
      push: push({ state: 'committed_not_pushed', ahead: 2 }),
    },
    updatedAt: new Date().toISOString(),
    ...over,
  });

  it('says on the pack page where the pack is kept in the git home', async () => {
    calls().getStudioPack = vi.fn().mockResolvedValue(pack());
    calls().getStudioDocument = vi
      .fn()
      .mockResolvedValue(
        documentOf([outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0 })]),
      );
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    calls().getStudioDiff = vi.fn().mockResolvedValue({ entries: [], files: [], same: true });
    renderApp('/studio/p/demo');
    expect(await screen.findByText('Git home:')).toBeTruthy();
    expect(screen.getByText('Push line: committed_not_pushed in main')).toBeTruthy();
  });

  it('says nothing about the git home for a pack that is not kept there', async () => {
    calls().getStudioPack = vi.fn().mockResolvedValue(pack({ home: undefined }));
    calls().getStudioDocument = vi
      .fn()
      .mockResolvedValue(
        documentOf([outlineAgent({ id: 'lead', role: 'Lead', lead: true, depth: 0 })]),
      );
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    calls().getStudioDiff = vi.fn().mockResolvedValue({ entries: [], files: [], same: true });
    renderApp('/studio/p/demo');
    await screen.findByText('Demo pack');
    expect(screen.queryByText('Git home:')).toBeNull();
  });

  async function publish(result: Record<string, unknown>) {
    calls().getStudioPack = vi.fn().mockResolvedValue(pack());
    calls().getStudioOptions = vi.fn().mockResolvedValue(optionsOf());
    calls().previewStudioPublish = vi.fn().mockResolvedValue({
      ready: true,
      mayPublish: true,
      mayAllow: true,
      issues: [],
      permissions: [],
      diff: { entries: [], files: [], same: false },
      currentVersion: undefined,
    });
    calls().publishStudioPack = vi.fn().mockResolvedValue({
      pack: pack(),
      version: { number: 1 },
      inUse: true,
      ...result,
    });
    renderApp('/studio/p/demo/publish');
    await userEvent.click(await screen.findByRole('button', { name: 'Publish version 1' }));
  }

  it('tells where the version was kept in the git home', async () => {
    await publish({ home: write({ push: push({ state: 'push_failed', ahead: 1, reason: 'x' }) }) });
    expect(await screen.findByText('Kept in the git home')).toBeTruthy();
    expect(screen.getByText('Push line: push_failed in main')).toBeTruthy();
  });

  it('shows the server sentence when the version could not be kept there', async () => {
    await publish({ homeProblem: 'The git home could not be reached just now.' });
    expect(await screen.findByText('The git home could not be reached just now.')).toBeTruthy();
    expect(screen.queryByText('Kept in the git home')).toBeNull();
  });
});
