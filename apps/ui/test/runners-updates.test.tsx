import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';
import { cliWarnings, updateLine } from '@/lib/runners';
import { choose } from './choose';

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
  os: 'macOS 15',
  version: '0.9.0',
  connected: true,
  createdAt: new Date(NOW).toISOString(),
  ...over,
});
const codexTooOld = {
  id: 'a2a-codex',
  installed: true,
  version: '2.2.0',
  signedIn: true,
  cli: { name: 'Codex CLI', version: '0.30.0', minimum: '0.40.0', tooOld: true },
};

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('update lines', () => {
  it('say one plain thing for each state', () => {
    const line = (state: string, target?: string) =>
      updateLine({ status: 'active', update: { state, channel: 'stable', target } as never });
    expect(line('current')).toBe('Up to date');
    expect(line('available')).toMatch(/update by itself/);
    expect(line('awaiting_approval', '1.4.0')).toBe(
      'Waiting for an administrator to approve 1.4.0',
    );
    expect(line('below_minimum')).toBe('Too old to run work: it is updating');
    expect(updateLine({ status: 'revoked', update: undefined })).toBeUndefined();
    expect(cliWarnings({ backends: [codexTooOld] })).toEqual([
      'Codex CLI 0.30.0 is older than 0.40.0 that this pack needs; update it on that machine.',
    ]);
  });
});

describe('Machines: updates', () => {
  it('shows an end user the version, one sentence and the CLI warning, and no admin detail', async () => {
    vi.mocked(apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['operator'],
    });
    calls().listRunners!.mockResolvedValue(
      page([
        runner({
          update: {
            state: 'awaiting_approval',
            channel: 'stable',
            target: '1.4.0',
            current: '0.9.0',
          },
          backends: [codexTooOld],
        }),
      ]),
    );
    renderApp('/runners');
    const card = await screen.findByLabelText('Machine Priya’s MacBook');
    expect(within(card).getByText('Version 0.9.0')).toBeTruthy();
    expect(within(card).getByText('Waiting for an administrator to approve 1.4.0')).toBeTruthy();
    expect(within(card).getByRole('alert').textContent).toMatch(
      /Codex CLI 0\.30\.0 is older than 0\.40\.0/,
    );
    await userEvent.click(within(card).getByRole('button', { name: /Details/ }));
    expect(screen.queryByText('Update state')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Updates and rollout' })).toBeNull();
  });

  it('gives an administrator the update state, last event and backend versions', async () => {
    calls().listRunners!.mockResolvedValue(
      page([
        runner({
          update: {
            state: 'current',
            channel: 'stable',
            current: '0.9.0',
            last: {
              state: 'rolled_back',
              version: '0.9.0',
              other: '1.0.0',
              detail: 'did not reconnect',
              at: new Date(NOW).toISOString(),
            },
          },
          backends: [codexTooOld],
        }),
      ]),
    );
    renderApp('/runners');
    const card = await screen.findByLabelText('Machine Priya’s MacBook');
    await userEvent.click(within(card).getByRole('button', { name: /Details/ }));
    const dl = screen.getByLabelText('Details of Priya’s MacBook');
    expect(
      within(dl).getByText(
        /rolled back · version 0\.9\.0 · \(1\.0\.0 failed\) · did not reconnect/,
      ),
    ).toBeTruthy();
    expect(
      within(dl).getByText(/wrapper 2\.2\.0 · Codex CLI 0\.30\.0 \(needs 0\.40\.0\)/),
    ).toBeTruthy();
  });

  it('lets an administrator choose the policy and approve a version', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(
      page([
        runner({ update: { state: 'awaiting_approval', channel: 'stable', target: '1.4.0' } }),
      ]),
    );
    calls().getRunnerSettings!.mockResolvedValue({
      enrolmentEnabled: false,
      attachRole: 'operator',
      updatePolicy: 'approve',
      channel: 'stable',
    });
    calls().updateRunnerSettings!.mockResolvedValue({});
    renderApp('/runners');
    await user.click(await screen.findByRole('button', { name: 'Updates and rollout' }));
    await user.click(await screen.findByRole('button', { name: 'Approve 1.4.0' }));
    expect(calls().updateRunnerSettings).toHaveBeenCalledWith({
      body: { approvedVersion: '1.4.0' },
    });
    await choose(user, screen.getByLabelText('How machines update'), 'pinned');
    expect(calls().updateRunnerSettings).toHaveBeenCalledWith({ body: { updatePolicy: 'pinned' } });
    await choose(user, screen.getByLabelText('Channel'), 'beta');
    expect(calls().updateRunnerSettings).toHaveBeenLastCalledWith({ body: { channel: 'beta' } });
  });

  it('edits the rollout when allowed and only shows it when not', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    const rollout = {
      minimum: '0.8.0',
      recommended: { stable: '1.0.0' },
      percentage: 25,
      stopped: false,
      canEdit: true,
      versions: [{ version: '0.9.0', count: 3 }],
    };
    calls().getRunnerRollout!.mockResolvedValue(rollout);
    calls()
      .updateRunnerRollout!.mockResolvedValueOnce({ ...rollout, percentage: 50 })
      .mockResolvedValue({ ...rollout, percentage: 50, stopped: true });
    const first = renderApp('/runners');
    await user.click(await screen.findByRole('button', { name: 'Updates and rollout' }));
    const input = await screen.findByLabelText('Percentage of machines');
    await user.clear(input);
    await user.type(input, '50');
    await user.click(screen.getByRole('button', { name: 'Set percentage' }));
    expect(calls().updateRunnerRollout).toHaveBeenCalledWith({ body: { percentage: 50 } });
    await user.click(screen.getByRole('button', { name: 'Stop rollout' }));
    expect(calls().updateRunnerRollout).toHaveBeenLastCalledWith({ body: { stopped: true } });
    expect(within(screen.getByLabelText('Machines by version')).getByText('3')).toBeTruthy();
    first.unmount();

    calls().getRunnerRollout!.mockResolvedValue({ ...rollout, canEdit: false });
    renderApp('/runners');
    await userEvent.click(await screen.findByRole('button', { name: 'Updates and rollout' }));
    await screen.findByText(/Only a platform administrator can change this/);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop rollout' })).toBeNull());
    expect((screen.getByLabelText('Percentage of machines') as HTMLInputElement).readOnly).toBe(
      true,
    );
  });
});
