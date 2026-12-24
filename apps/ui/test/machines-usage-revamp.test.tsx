import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';
import { fieldToLimit, limitToField } from '@/lib/quotas';
import { choose, chosen } from './choose';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const runner = (over: Record<string, unknown> = {}) => ({
  id: 'rnr_a',
  orgId: 'org_local',
  name: 'Desk A',
  kind: 'client',
  status: 'active',
  attachedVia: 'browser',
  ownerId: 'u_priya',
  connected: true,
  createdAt: new Date().toISOString(),
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('Keep on one version', () => {
  it('can be finished on an organisation that holds no version yet', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([runner()]));
    calls().getRunnerSettings!.mockResolvedValue({
      enrolmentEnabled: false,
      attachRole: 'operator',
      updatePolicy: 'auto',
      channel: 'stable',
    });
    calls()
      .updateRunnerSettings!.mockRejectedValueOnce(
        new ApiError('Pinning needs the version to stay on', 400),
      )
      .mockResolvedValue({
        enrolmentEnabled: false,
        attachRole: 'operator',
        updatePolicy: 'pinned',
        pinnedVersion: '1.4.0',
        channel: 'stable',
      });
    renderApp('/runners');
    await user.click(await screen.findByRole('button', { name: 'Updates and rollout' }));
    await choose(user, await screen.findByLabelText('How machines update'), 'pinned');
    expect(calls().updateRunnerSettings).toHaveBeenCalledWith({ body: { updatePolicy: 'pinned' } });
    // The refusal is expected: the version field is there at once and says what it needs, with no error toast.
    const input = await screen.findByLabelText('Version to keep');
    expect(screen.queryByText('Could not save the setting')).toBeNull();
    expect(chosen(screen.getByLabelText('How machines update'))).toBe('pinned');
    const keep = screen.getByRole('button', { name: 'Keep on this version' }) as HTMLButtonElement;
    expect(keep.disabled).toBe(true);
    await user.type(input, '1.4');
    await user.tab();
    expect(screen.getByText('A version looks like 1.4.0')).toBeTruthy();
    await user.type(input, '.0 ');
    expect(screen.queryByText('A version looks like 1.4.0')).toBeNull();
    await user.click(keep);
    await waitFor(() =>
      expect(calls().updateRunnerSettings).toHaveBeenLastCalledWith({
        body: { updatePolicy: 'pinned', pinnedVersion: '1.4.0' },
      }),
    );
    expect(await screen.findByText('Machines stay on 1.4.0')).toBeTruthy();
  });
});

describe('limits form', () => {
  it('reads and writes storage in GB, and sends whole bytes', () => {
    expect(limitToField('bytes', 1_500_000_000)).toBe('1.5');
    expect(fieldToLimit('bytes', '2.25')).toBe(2_250_000_000);
    expect(fieldToLimit('bytes', ' ')).toBe('empty');
    expect(fieldToLimit('bytes', '-1')).toBe('invalid');
    expect(fieldToLimit('count', '1.5')).toBe('invalid');
    expect(fieldToLimit('count', '40')).toBe(40);
  });

  it('takes storage in GB on the page and says what is wrong after the field is left', async () => {
    const user = userEvent.setup();
    const usage = {
      orgId: 'org_local',
      limits: {
        concurrentRuns: 5,
        runsPerDay: 100,
        sandboxMinutesPerMonth: null,
        storageBytes: 1_500_000_000,
        runners: null,
      },
      overrides: { storageBytes: 1_500_000_000 },
      usage: {
        concurrentRuns: 1,
        runsPerDay: 2,
        sandboxMinutesPerMonth: 0,
        storageBytes: 0,
        runners: 0,
      },
      queuedRuns: 0,
      period: { day: '2026-12-16', month: '2026-12' },
      storageCovers: ['artifacts'],
      canEdit: true,
    };
    calls().getOrgUsage!.mockResolvedValue(usage);
    calls().setOrgQuotas!.mockResolvedValue(usage);
    renderApp('/usage');
    await user.click(await screen.findByRole('button', { name: /Change limits/ }));
    const storage = screen.getByLabelText('Storage') as HTMLInputElement;
    expect(storage.value).toBe('1.5');
    await user.clear(storage);
    await user.type(storage, 'lots');
    expect(screen.queryByText('Use a number, zero or more')).toBeNull();
    await user.tab();
    expect(screen.getByText('Use a number, zero or more')).toBeTruthy();
    await user.clear(storage);
    await user.type(storage, '2.25');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() =>
      expect(calls().setOrgQuotas).toHaveBeenCalledWith({
        params: { orgId: 'org_local' },
        body: { limits: { storageBytes: 2_250_000_000 } },
      }),
    );
  });
});

describe('Connect a machine: what counts as new', () => {
  it('does not take a machine from a list cached before the page opened as the new one', async () => {
    calls().listRunners!.mockResolvedValue(page([runner()]));
    const { router } = renderApp('/runners');
    await screen.findByLabelText('Machine Desk A');
    // Desk B was attached before the connect page opened, after the list above was fetched.
    calls().listRunners!.mockResolvedValue(
      page([runner(), runner({ id: 'rnr_b', name: 'Desk B' })]),
    );
    await router.navigate({ to: '/runners/connect' });
    await waitFor(() => expect(screen.getByText(/Already online: Desk A, Desk B/)).toBeTruthy());
    expect(screen.queryByText(/is connected/)).toBeNull();
  });

  it('says a new machine is waiting for approval, and only shows the way on once it is online', async () => {
    const { qc } = renderApp('/runners/connect');
    await screen.findByText(/Waiting for a machine to connect/);
    // The first list (empty) has arrived: it is what the page compares with.
    await waitFor(() => expect(qc.getQueryState(['runners', 'list'])?.status).toBe('success'));
    calls().listRunners!.mockResolvedValue(
      page([runner({ id: 'rnr_new', name: 'New box', status: 'pending', connected: false })]),
    );
    await qc.invalidateQueries({ queryKey: ['runners'] });
    const step = (await screen.findByText(/is waiting for approval/)).closest('li')!;
    expect(within(step).getByText('New box')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Start a run' })).toBeNull();
    calls().listRunners!.mockResolvedValue(page([runner({ id: 'rnr_new', name: 'New box' })]));
    await qc.invalidateQueries({ queryKey: ['runners'] });
    expect(await screen.findByText(/is connected/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start a run' })).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'See it under Machines' }).getAttribute('href'),
    ).toContain('runner=rnr_new');
  });
});
