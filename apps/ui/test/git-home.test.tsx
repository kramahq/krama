import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const push = (over: Record<string, unknown> = {}) => ({
  state: 'pushed',
  ahead: 0,
  head: 'abcdef0123456789',
  pushedAt: minutesAgo(120),
  ...over,
});
const repo = (over: Record<string, unknown> = {}) => ({
  name: 'main',
  url: 'https://github.com/acme/krama-home.git',
  branch: 'trunk',
  default: true,
  push: push(),
  ...over,
});
const home = (repositories: unknown[], canEdit = true) => ({ repositories, canEdit });

const asAuthor = () =>
  (apiMock as unknown as Spies).me!.mockResolvedValue({ ...me, roles: ['author'] });

beforeEach(() => {
  resetApi();
  localStorage.clear();
  Object.assign(apiMock.api as object, {
    getGitHome: vi.fn().mockResolvedValue(home([repo()])),
    setGitHomeRepository: vi.fn().mockResolvedValue(repo()),
    removeGitHomeRepository: vi.fn().mockResolvedValue(undefined),
    pushGitHomeRepository: vi.fn().mockResolvedValue(repo()),
  });
});

describe('Settings → Git home', () => {
  it('shows an end user the state in words, and the address only under Details', async () => {
    asAuthor();
    renderApp('/settings/git-home');
    expect(await screen.findByRole('heading', { name: 'main' })).toBeTruthy();
    expect(screen.getByText('Default')).toBeTruthy();
    expect(screen.getByText('Pushed')).toBeTruthy();
    expect(screen.getByText('Everything is in the repository.')).toBeTruthy();
    expect(screen.queryByText(/github\.com/)).toBeNull();
    expect(screen.queryByText('abcdef01')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('https://github.com/acme/krama-home.git')).toBeTruthy();
    expect(screen.getByText('trunk')).toBeTruthy();
    expect(screen.getByText("Pushed with this server's own git access")).toBeTruthy();
    expect(screen.getByText('abcdef01')).toBeTruthy();
    expect(screen.getByText(/2 hr\. ago|2 hours ago/)).toBeTruthy();
    // An author changes nothing here.
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop using this repository' })).toBeNull();
  });

  it('names the secret that pushes, in Details', async () => {
    calls().getGitHome!.mockResolvedValue(home([repo({ credential: 'GIT_TOKEN' })]));
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }));
    expect(screen.getByText('Pushed with the secret GIT_TOKEN')).toBeTruthy();
  });

  it('says a push failed, shows why, and tries again', async () => {
    asAuthor();
    calls().getGitHome!.mockResolvedValue(
      home([
        repo({
          push: push({ state: 'push_failed', ahead: 2, reason: 'The remote refused: no access.' }),
        }),
      ]),
    );
    calls().pushGitHomeRepository!.mockResolvedValue(repo());
    renderApp('/settings/git-home');
    expect(await screen.findByText('Push failed')).toBeTruthy();
    expect(
      screen.getByText('2 changes are saved on this instance. The push did not work.'),
    ).toBeTruthy();
    expect(screen.getByText('The remote refused: no access.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(calls().pushGitHomeRepository).toHaveBeenCalledWith({ params: { name: 'main' } }),
    );
    expect(await screen.findByText('Pushed')).toBeTruthy();
    expect(screen.queryByText('The remote refused: no access.')).toBeNull();
  });

  it('offers "Push now" for commits not pushed yet, and shows a push that fails again without a toast', async () => {
    calls().getGitHome!.mockResolvedValue(
      home([repo({ push: push({ state: 'committed_not_pushed', ahead: 1 }) })]),
    );
    calls().pushGitHomeRepository!.mockResolvedValue(
      repo({ push: push({ state: 'push_failed', ahead: 1, reason: 'Could not reach it.' }) }),
    );
    renderApp('/settings/git-home');
    expect(await screen.findByText('Not pushed yet')).toBeTruthy();
    expect(
      screen.getByText('1 change is saved on this instance and not in the repository yet.'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Push now' }));
    expect(await screen.findByText('Push failed')).toBeTruthy();
    expect(screen.getByText('Could not reach it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('says so when nothing has been kept yet', async () => {
    calls().getGitHome!.mockResolvedValue(home([repo({ push: { state: 'empty', ahead: 0 } })]));
    renderApp('/settings/git-home');
    expect(await screen.findByText('Nothing has been kept here yet.')).toBeTruthy();
  });

  it('gives an author no way to add a repository, and an empty page says an administrator sets it up', async () => {
    asAuthor();
    calls().getGitHome!.mockResolvedValue(home([], false));
    renderApp('/settings/git-home');
    expect(await screen.findByText('No git home yet')).toBeTruthy();
    expect(screen.getByText('An administrator sets this up.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add a repository/ })).toBeNull();
  });

  it('invites an administrator to add the first repository', async () => {
    calls().getGitHome!.mockResolvedValue(home([]));
    renderApp('/settings/git-home');
    expect(await screen.findByText('No git home yet')).toBeTruthy();
    expect(
      screen.getByText('Add a repository and what is made here will be saved to it.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add a repository/ })).toBeTruthy();
  });

  it('adds a repository with only an address', async () => {
    calls().getGitHome!.mockResolvedValue(home([]));
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: /Add a repository/ }));
    const dialog = screen.getByRole('dialog', { name: 'Add a repository' });
    // Only the address is asked for until More options is opened.
    expect(within(dialog).queryByLabelText('Branch')).toBeNull();
    await userEvent.type(
      within(dialog).getByLabelText('Repository address'),
      'https://github.com/acme/home.git',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls().setGitHomeRepository).toHaveBeenCalledTimes(1));
    expect(calls().setGitHomeRepository).toHaveBeenCalledWith({
      params: { name: 'main' },
      body: { url: 'https://github.com/acme/home.git' },
    });
  });

  it('adds a second repository with a name, a branch, a secret and as the default', async () => {
    calls().getGitHome!.mockResolvedValue(home([repo()]));
    calls().listOrgSecrets!.mockResolvedValue({
      items: [{ name: 'GIT_TOKEN', kind: 'other' }],
      total: 1,
    });
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: /Add a repository/ }));
    const dialog = screen.getByRole('dialog', { name: 'Add a repository' });
    await userEvent.type(
      within(dialog).getByLabelText('Repository address'),
      'https://github.com/acme/second.git',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'More options' }));
    // A second repository needs a name of its own.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Give the repository a name.')).toBeTruthy();
    expect(calls().setGitHomeRepository).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'second');
    await userEvent.clear(within(dialog).getByLabelText('Branch'));
    await userEvent.type(within(dialog).getByLabelText('Branch'), 'develop');
    await choose(userEvent, within(dialog).getByLabelText('Secret to push with'), 'GIT_TOKEN');
    await userEvent.click(within(dialog).getByLabelText('Use as the default'));
    expect(within(dialog).getByRole('link', { name: 'Credentials' })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls().setGitHomeRepository).toHaveBeenCalledTimes(1));
    expect(calls().setGitHomeRepository).toHaveBeenCalledWith({
      params: { name: 'second' },
      body: {
        url: 'https://github.com/acme/second.git',
        branch: 'develop',
        credential: 'GIT_TOKEN',
        default: true,
      },
    });
  });

  it('refuses a token in the address before asking the server', async () => {
    calls().getGitHome!.mockResolvedValue(home([]));
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: /Add a repository/ }));
    const dialog = screen.getByRole('dialog', { name: 'Add a repository' });
    await userEvent.type(
      within(dialog).getByLabelText('Repository address'),
      'https://user:secret@github.com/acme/home.git',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(
      await within(dialog).findByText(
        'Take the user name or token out of the address and name a secret instead.',
      ),
    ).toBeTruthy();
    expect(calls().setGitHomeRepository).not.toHaveBeenCalled();
  });

  it("shows the server's refusal inline, in the dialog", async () => {
    calls().getGitHome!.mockResolvedValue(home([]));
    calls().setGitHomeRepository!.mockRejectedValue(
      new ApiError('That secret does not exist.', 422),
    );
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: /Add a repository/ }));
    const dialog = screen.getByRole('dialog', { name: 'Add a repository' });
    await userEvent.type(
      within(dialog).getByLabelText('Repository address'),
      'https://github.com/acme/home.git',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    const sentence = await within(dialog).findByText('That secret does not exist.');
    expect(sentence.closest('[role="alert"]')).toBeTruthy();
    // The dialog stays so the address can be fixed.
    expect(screen.getByRole('dialog', { name: 'Add a repository' })).toBeTruthy();
  });

  it('changes a repository with the name fixed', async () => {
    calls().getGitHome!.mockResolvedValue(home([repo({ credential: 'GIT_TOKEN' })]));
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    const dialog = screen.getByRole('dialog', { name: 'Change main' });
    const address = within(dialog).getByLabelText('Repository address') as HTMLInputElement;
    expect(address.value).toBe('https://github.com/acme/krama-home.git');
    await userEvent.clear(address);
    await userEvent.type(address, 'https://github.com/acme/moved.git');
    await userEvent.click(within(dialog).getByRole('button', { name: 'More options' }));
    expect((within(dialog).getByLabelText('Name') as HTMLInputElement).readOnly).toBe(true);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls().setGitHomeRepository).toHaveBeenCalledTimes(1));
    expect(calls().setGitHomeRepository).toHaveBeenCalledWith({
      params: { name: 'main' },
      body: { url: 'https://github.com/acme/moved.git', branch: 'trunk', credential: 'GIT_TOKEN' },
    });
  });

  it('asks before it stops using a repository, and shows a refusal in the dialog', async () => {
    calls().removeGitHomeRepository!.mockRejectedValueOnce(
      new ApiError('Push what was made here first.', 409),
    );
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop using this repository' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Stop using main?' });
    expect(
      within(dialog).getByText(
        'Packs that refer to it keep working. Nothing is deleted from the repository.',
      ),
    ).toBeTruthy();
    expect(calls().removeGitHomeRepository).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop using it' }));
    expect(await within(dialog).findByText('Push what was made here first.')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop using it' }));
    await waitFor(() => expect(calls().removeGitHomeRepository).toHaveBeenCalledTimes(2));
    expect(calls().removeGitHomeRepository).toHaveBeenLastCalledWith({ params: { name: 'main' } });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('Settings → Git home: trying again by itself', () => {
  const waiting = (retry: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    home([
      repo({
        push: push({
          state: 'push_failed',
          ahead: 1,
          reason: 'Could not reach it.',
          retry,
          ...over,
        }),
      }),
    ]);

  it('says when Krama will try again by itself, and keeps the button', async () => {
    const nextAt = new Date(Date.now() + 10 * 60_000).toISOString();
    calls().getGitHome!.mockResolvedValue(waiting({ attempts: 2, max: 6, nextAt, stopped: false }));
    renderApp('/settings/git-home');
    expect(
      await screen.findByText(/^Krama will try again by itself at \d{1,2}[:.]\d{2}/),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    // The count is for the detail, not for the plain sentence.
    expect(screen.queryByText(/of 6/)).toBeNull();
  });

  it('says it stopped, and after how many tries', async () => {
    calls().getGitHome!.mockResolvedValue(waiting({ attempts: 5, max: 5, stopped: true }));
    renderApp('/settings/git-home');
    expect(await screen.findByText('Krama stopped trying by itself after 5 tries.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('Settings → Git home: what is kept here', () => {
  beforeEach(() => {
    Object.assign(apiMock.api as object, {
      getGitHomeContents: vi.fn().mockResolvedValue({
        repository: 'main',
        agents: [
          {
            id: 'h-aaaaaaaaaaaa',
            name: 'letters',
            backend: 'a2a-claude',
            dir: 'agents/letters',
            sha: 'a'.repeat(40),
          },
        ],
        packs: [{ name: 'tidy-notes', dir: 'packs/tidy-notes', sha: 'b'.repeat(40), studio: true }],
      }),
      removeGitHomePack: vi.fn().mockResolvedValue({
        repository: 'main',
        url: 'https://github.com/acme/krama-home.git',
        dir: 'packs/tidy-notes',
        sha: 'c'.repeat(40),
        committed: true,
        push: push({ state: 'committed_not_pushed', ahead: 1 }),
      }),
    });
  });

  it('lists agents (linked) and packs, asking nothing until it is opened', async () => {
    renderApp('/settings/git-home');
    await screen.findByRole('heading', { name: 'main' });
    expect(calls().getGitHomeContents).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'What is kept here' }));
    const link = await screen.findByRole('link', { name: /letters/ });
    expect(link.getAttribute('href')).toBe('/agent-catalogue/h-aaaaaaaaaaaa');
    expect(screen.getByText('tidy-notes')).toBeTruthy();
    expect(calls().getGitHomeContents).toHaveBeenCalledWith({ params: { name: 'main' } });
  });

  it('removes a pack after a plain question, and shows the push line', async () => {
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: 'What is kept here' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove tidy-notes' }));
    const dialog = screen.getByRole('alertdialog');
    expect(
      within(dialog).getByText(
        'It is taken out of the repository as a new commit. Earlier versions stay in its history.',
      ),
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
    await waitFor(() =>
      expect(calls().removeGitHomePack).toHaveBeenCalledWith({
        params: { name: 'main', pack: 'tidy-notes' },
      }),
    );
    expect(await screen.findByText('tidy-notes is taken out of the repository.')).toBeTruthy();
    expect(screen.getAllByText('Not pushed yet').length).toBeGreaterThan(0);
  });

  it('shows the refusal in the dialog when an installed pack uses the pack', async () => {
    calls().removeGitHomePack!.mockRejectedValue(
      new ApiError('The installed pack tidy-team uses it.', 409),
    );
    renderApp('/settings/git-home');
    await userEvent.click(await screen.findByRole('button', { name: 'What is kept here' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove tidy-notes' }));
    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
    expect(await within(dialog).findByText('The installed pack tidy-team uses it.')).toBeTruthy();
  });
});
