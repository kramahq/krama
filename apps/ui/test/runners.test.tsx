import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { capabilities, me, run } from './fixtures';
import { ApiError } from '@kramahq/sdk';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const runsApi = () => apiMock.runs as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const NOW = Date.now();
const runner = (over: Record<string, unknown> = {}) => ({
  id: 'rnr_laptop',
  orgId: 'org_local',
  name: 'Priya’s MacBook',
  kind: 'client',
  status: 'active',
  attachedVia: 'browser',
  ownerId: 'u_priya',
  ownerName: 'Priya',
  os: 'macOS 15',
  version: '0.9.0',
  connected: true,
  keyThumbprint: 'tHuMb123',
  keyAlg: 'EdDSA',
  createdAt: new Date(NOW - 86_400_000).toISOString(),
  attachedAt: new Date(NOW - 86_400_000).toISOString(),
  lastTokenAt: new Date(NOW - 3 * 3_600_000).toISOString(),
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('Connect a machine', () => {
  it('gives one command for the OS, switches for Windows, and shows the machine once it attaches', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([]));
    const { qc } = renderApp('/runners/connect');
    const cmd = await screen.findByLabelText('Install command for macOS and Linux');
    expect(cmd.textContent).toMatch(/^curl -fsSL https?:\/\/[^ ]+\/install\.sh \| sh$/);
    expect(screen.getByText(/It opens your browser to approve this machine/)).toBeTruthy();
    expect(screen.getByText(/Waiting for a machine to connect/)).toBeTruthy();

    await user.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByLabelText('Install command for Windows').textContent).toMatch(
      /^irm https?:\/\/[^ ]+\/install\.ps1 \| iex$/,
    );

    // The machine attaches; the list notices without a reload.
    calls().listRunners!.mockResolvedValue(page([runner()]));
    await qc.invalidateQueries({ queryKey: ['runners'] });
    expect(await screen.findByText(/is connected/)).toBeTruthy();
    expect(screen.getByText('Priya’s MacBook')).toBeTruthy();
  });

  it('keeps device codes, enrolment tokens and the attach role behind Advanced, for administrators only', async () => {
    const user = userEvent.setup();
    calls().getRunnerSettings!.mockResolvedValue({
      enrolmentEnabled: true,
      attachRole: 'operator',
    });
    calls().createEnrolmentToken!.mockResolvedValue({
      id: 'ret_1',
      token: 'kre_secret',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
    });
    renderApp('/runners/connect');
    await screen.findByLabelText('Install command for macOS and Linux');
    expect(screen.queryByText('Unattended machines')).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('A machine with no browser')).toBeTruthy();
    expect(screen.getByLabelText('Lowest role that may approve a machine')).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Make a token' }));
    const cmd = await screen.findByLabelText('Enrolment command');
    expect(cmd.textContent).toContain('KRAMA_ENROLL=kre_secret');
    expect(screen.getByText(/shown only once/)).toBeTruthy();
  });

  it('shows no Advanced section to a person who is not an administrator', async () => {
    vi.mocked(apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['operator'],
    });
    renderApp('/runners/connect');
    await screen.findByLabelText('Install command for macOS and Linux');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Advanced' })).toBeNull());
  });
});

describe('Machines', () => {
  it('says in plain words whether each machine is online, offline or revoked, and hides the detail', async () => {
    calls().listRunners!.mockResolvedValue(
      page([
        runner(),
        runner({ id: 'rnr_old', name: 'Old desktop', connected: false }),
        runner({
          id: 'rnr_gone',
          name: 'Lost phone',
          status: 'revoked',
          connected: false,
          revokedAt: new Date(NOW - 2 * 86_400_000).toISOString(),
        }),
        runner({ id: 'rnr_sam', name: 'Sam’s box', ownerId: 'u_sam', ownerName: 'Sam' }),
      ]),
    );
    renderApp('/runners');
    const mine = (await screen.findByText('Priya’s MacBook')).closest(
      '[aria-label]',
    ) as HTMLElement;
    expect(within(mine).getByText('Online')).toBeTruthy();
    expect(within(mine).getByText(/Your machine/)).toBeTruthy();
    expect(screen.getByText(/Offline since 3 hr\. ago/)).toBeTruthy();
    expect(screen.getByText(/Revoked 2 days ago/)).toBeTruthy();
    expect(screen.getByText(/Sam's machine/)).toBeTruthy();
    // No key or id on the plain view.
    expect(screen.queryByText('tHuMb123')).toBeNull();
    await userEvent.click(within(mine).getByRole('button', { name: /Details/ }));
    const dl = screen.getByLabelText('Details of Priya’s MacBook');
    expect(within(dl).getByText('rnr_laptop')).toBeTruthy();
    expect(within(dl).getByText(/tHuMb123/)).toBeTruthy();
    expect(within(dl).getByText('macOS 15')).toBeTruthy();
  });

  it('asks before revoking, says what happens, and only then calls the API', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    calls().revokeRunner!.mockResolvedValue(runner({ status: 'revoked' }));
    renderApp('/runners');
    await user.click(await screen.findByRole('button', { name: 'Revoke: Priya’s MacBook' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toMatch(/disconnected at once/);
    expect(dialog.textContent).toMatch(/connect it again/);
    expect(calls().revokeRunner).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Revoke: Priya’s MacBook' }));
    await user.click(screen.getByRole('button', { name: 'Revoke machine' }));
    await waitFor(() =>
      expect(calls().revokeRunner).toHaveBeenCalledWith({ params: { id: 'rnr_laptop' } }),
    );
  });
});

describe('Machines: names, last seen, tokens (#110)', () => {
  it('lets the owner rename a machine, checks the name first, and sends only the name', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    calls().updateRunner!.mockResolvedValue(runner({ name: 'Work laptop' }));
    renderApp('/runners');
    await user.click(await screen.findByRole('button', { name: 'Rename: Priya’s MacBook' }));
    const input = screen.getByLabelText('Machine name');
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText('Give the machine a name.')).toBeTruthy();
    expect(calls().updateRunner).not.toHaveBeenCalled();
    await user.type(input, '  Work laptop ');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(calls().updateRunner).toHaveBeenCalledWith({
        params: { id: 'rnr_laptop' },
        body: { name: 'Work laptop' },
      }),
    );
    await waitFor(() => expect(screen.queryByLabelText('Machine name')).toBeNull());
  });

  it('offers no rename for a colleague’s machine to a non-administrator, nor for a revoked one', async () => {
    vi.mocked(apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['operator'],
    });
    calls().listRunners!.mockResolvedValue(
      page([
        runner({ id: 'rnr_sam', name: 'Sam’s box', ownerId: 'u_sam', ownerName: 'Sam' }),
        runner({ id: 'rnr_gone', name: 'Lost phone', status: 'revoked', connected: false }),
      ]),
    );
    renderApp('/runners');
    await screen.findByText('Sam’s box');
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull();
  });

  it('says offline since the time it was last seen, and shows the link and leases to administrators', async () => {
    calls().listRunners!.mockResolvedValue(
      page([
        runner({
          connected: false,
          lastSeenAt: new Date(NOW - 20 * 60_000).toISOString(),
          link: {
            state: 'disconnected',
            session: 'resumable',
            since: new Date(NOW - 20 * 60_000).toISOString(),
            graceEndsAt: new Date(NOW + 40 * 60_000).toISOString(),
          },
          runs: [{ runId: 'run_42', lease: 'held' }],
        }),
      ]),
    );
    renderApp('/runners');
    expect(await screen.findByText(/Offline since 20 min\. ago/)).toBeTruthy();
    expect(screen.queryByText(/run_42/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Details/ }));
    const dl = screen.getByLabelText('Details of Priya’s MacBook');
    expect(within(dl).getByText(/away since .*session resumable/)).toBeTruthy();
    expect(within(dl).getByText('Runs wait for it until')).toBeTruthy();
    expect(within(dl).getByText('run_42 (lease held)')).toBeTruthy();
  });

  it('revokes an enrolment token nobody used, after asking', async () => {
    const user = userEvent.setup();
    calls().getRunnerSettings!.mockResolvedValue({
      enrolmentEnabled: true,
      attachRole: 'operator',
    });
    calls().listEnrolmentTokens!.mockResolvedValue(
      page([
        {
          id: 'ret_1',
          label: 'Row 3',
          createdBy: 'u_priya',
          createdAt: new Date(NOW - 60_000).toISOString(),
          expiresAt: new Date(NOW + 3_000_000).toISOString(),
          state: 'unused',
        },
        {
          id: 'ret_2',
          label: 'Row 4',
          createdBy: 'u_priya',
          createdAt: new Date(NOW - 60_000).toISOString(),
          expiresAt: new Date(NOW + 3_000_000).toISOString(),
          state: 'revoked',
        },
      ]),
    );
    renderApp('/runners/connect');
    await user.click(await screen.findByRole('button', { name: 'Advanced' }));
    expect(await screen.findByText('Revoked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revoke token: Row 4' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Revoke token: Row 3' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toMatch(/No machine can attach with it/);
    await user.click(within(dialog).getByRole('button', { name: 'Revoke token' }));
    await waitFor(() =>
      expect(calls().revokeEnrolmentToken).toHaveBeenCalledWith({ params: { id: 'ret_1' } }),
    );
  });
});

describe('a machine on the fallback (#146)', () => {
  const blocked = (over: Record<string, unknown> = {}) =>
    runner({
      connected: false,
      fallback: {
        since: new Date(NOW - 10 * 60_000).toISOString(),
        lastPollAt: new Date(NOW - 20_000).toISOString(),
        reason: 'ws_refused',
        attempts: 4,
        hint: 'Something between this machine and Krama refuses WebSocket connections.',
      },
      ...over,
    });

  it('says it is reaching Krama through the fallback and what usually causes it, not plain offline', async () => {
    calls().listRunners!.mockResolvedValue(page([blocked()]));
    renderApp('/runners');
    expect(await screen.findByText('Reaching Krama through the fallback')).toBeTruthy();
    expect(screen.queryByText(/Offline since/)).toBeNull();
    expect(screen.getByText(/its connection to Krama is blocked/)).toBeTruthy();
    expect(screen.getByText(/refuses WebSocket connections/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Details/ }));
    const dl = screen.getByLabelText('Details of Priya’s MacBook');
    expect(within(dl).getByText('WebSocket refused (ws_refused)')).toBeTruthy();
    expect(within(dl).getByText('4')).toBeTruthy();
  });

  it('keeps the exact reason from a person who is not an administrator', async () => {
    vi.mocked(apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['operator'],
    });
    calls().listRunners!.mockResolvedValue(page([blocked()]));
    renderApp('/runners');
    expect(await screen.findByText('Reaching Krama through the fallback')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(screen.queryByText(/ws_refused/)).toBeNull();
  });

  it('is offline again once the server no longer lists a fallback', async () => {
    calls().listRunners!.mockResolvedValue(page([runner({ connected: false })]));
    renderApp('/runners');
    expect(await screen.findByText(/Offline since/)).toBeTruthy();
    expect(screen.queryByText(/through the fallback/)).toBeNull();
  });
});

describe('Run on', () => {
  it('is left out until a machine is attached, and then defaults to Automatic', async () => {
    renderApp('/runs/new');
    await screen.findByText('Start run');
    expect(screen.queryByText('Run on')).toBeNull();
  });

  it('offers Automatic as the default once a machine is attached, with placement detail for admins', async () => {
    calls().listRunners!.mockResolvedValue(page([runner()]));
    renderApp('/runs/new');
    expect(await screen.findByText('Run on')).toBeTruthy();
    expect((screen.getByRole('radio', { name: /Automatic/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByText(/Krama picks the right place for each agent/)).toBeTruthy();
    // Hosted is not offered where the server has no sandboxes.
    expect(screen.queryByRole('radio', { name: /Hosted/ })).toBeNull();
    expect(screen.getByLabelText('Where Automatic can place agents').textContent).toMatch(
      /Priya’s MacBook · Your machine · online/,
    );
  });

  it('explains each choice in a sentence, and sends the laptop as the whole run’s place', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner({ ownerId: 'u_priya' })]));
    renderApp('/runs/new');
    await screen.findByText('Run on');
    await user.click(screen.getByRole('radio', { name: 'My machine' }));
    expect(screen.getByText(/Every agent runs on your machine/)).toBeTruthy();
    await user.type(screen.getByLabelText('What should the team do?'), 'Fix it');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() =>
      expect(runsApi().create).toHaveBeenCalledWith(
        expect.objectContaining({ placement: { default: { runner: 'rnr_laptop' } } }),
      ),
    );
  });

  it('offers Hosted when the server has sandboxes, and says what it needs', async () => {
    const user = userEvent.setup();
    (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(
      capabilities({ placement: { hosted: true } }),
    );
    renderApp('/runs/new');
    await screen.findByText('Run on');
    await user.click(screen.getByRole('radio', { name: 'Hosted' }));
    expect(screen.getByText(/personal subscription cannot run there/)).toBeTruthy();
    await user.type(screen.getByLabelText('What should the team do?'), 'Fix it');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() =>
      expect(runsApi().create).toHaveBeenCalledWith(
        expect.objectContaining({ placement: { default: 'hosted' } }),
      ),
    );
  });

  it('sends nothing for Automatic, so the pack’s own wishes apply', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    renderApp('/runs/new');
    await screen.findByText('Run on');
    await user.type(screen.getByLabelText('What should the team do?'), 'Fix it');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(runsApi().create).toHaveBeenCalled());
    expect(runsApi().create!.mock.calls[0]![0]).not.toHaveProperty('placement');
  });

  it('lets an administrator place agents one by one', async () => {
    const user = userEvent.setup();
    (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(
      capabilities({ placement: { hosted: true } }),
    );
    calls().listRunners!.mockResolvedValue(page([runner()]));
    renderApp('/runs/new');
    await screen.findByText('Run on');
    await user.click(screen.getByRole('button', { name: 'Choose per agent' }));
    const group = screen.getByRole('group', { name: 'Placement per agent' });
    await user.selectOptions(within(group).getByLabelText('Where orchestrator runs'), 'hosted');
    await user.type(screen.getByLabelText('What should the team do?'), 'Fix it');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() =>
      expect(runsApi().create).toHaveBeenCalledWith(
        expect.objectContaining({ placement: { agents: { orchestrator: 'hosted' } } }),
      ),
    );
  });

  it('says why a run cannot be placed, in plain words', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    runsApi().create!.mockRejectedValueOnce(
      new ApiError('coder cannot run hosted: it needs an API key.', 409),
    );
    renderApp('/runs/new');
    await screen.findByText('Run on');
    await user.type(screen.getByLabelText('What should the team do?'), 'Fix it');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    expect(await screen.findByText('This run cannot be placed')).toBeTruthy();
    expect(screen.getByText(/coder cannot run hosted/)).toBeTruthy();
  });
});

describe('where agents run, on the run', () => {
  const placed = {
    request: {},
    decidedAt: '2026-12-16T09:00:00.000Z',
    agents: {
      lead: {
        agentId: 'lead',
        requested: 'hosted',
        where: { type: 'hosted' },
        reason: 'Runs in a hosted sandbox, as it was set.',
        mode: 'apiKey',
        considered: [{ place: 'a hosted sandbox', ok: true, why: 'can run it' }],
        warnings: [],
      },
      coder: {
        agentId: 'coder',
        requested: 'auto',
        where: { type: 'runner', runnerId: 'rnr_laptop', name: 'Priya’s MacBook', kind: 'client' },
        reason: 'Runs on Priya’s MacBook: it signs in with a subscription login.',
        considered: [
          { place: 'Priya’s MacBook', ok: true, why: 'can run it' },
          { place: 'a hosted sandbox', ok: false, why: 'coder needs an API key to run hosted.' },
        ],
        warnings: ['Priya’s MacBook could not say whether a2a-claude is signed in.'],
      },
    },
  };
  beforeEach(() => localStorage.setItem('krama.runView', 'details'));

  it('names the place of each agent for anyone, and keeps the reasoning for administrators', async () => {
    const user = userEvent.setup();
    runsApi().get!.mockResolvedValue(run({ placement: placed } as never));
    renderApp('/runs/run_1');
    const where = await screen.findByRole('region', { name: 'Where agents run' });
    expect(within(where).getByText('A hosted sandbox')).toBeTruthy();
    expect(within(where).getByText('Priya’s MacBook')).toBeTruthy();
    expect(within(where).getByText(/it signs in with a subscription login/)).toBeTruthy();
    // An administrator can open each agent for every place that was looked at.
    await user.click(within(where).getByText('Details for coder'));
    expect(within(where).getByText(/coder needs an API key to run hosted/)).toBeTruthy();
    expect(within(where).getByText(/could not say whether/)).toBeTruthy();
  });

  it('shows no per-agent details to someone who is not an administrator', async () => {
    (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['requester'],
      permissions: [],
    } as never);
    runsApi().get!.mockResolvedValue(run({ placement: placed } as never));
    renderApp('/runs/run_1');
    const where = await screen.findByRole('region', { name: 'Where agents run' });
    expect(within(where).getByText('Priya’s MacBook')).toBeTruthy();
    expect(within(where).queryByText('Details for coder')).toBeNull();
  });
});
