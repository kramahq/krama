import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(within(mine).getByText(/Your laptop/)).toBeTruthy();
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
    expect((screen.getByRole('radio', { name: /My laptop/ }) as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(screen.getByLabelText('Where Automatic can place agents').textContent).toMatch(
      /Priya’s MacBook · Your laptop · online/,
    );
  });
});
