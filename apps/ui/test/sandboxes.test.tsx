import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';
import { choose } from './choose';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const usage = () => ({
  orgId: 'org_local',
  limits: {
    concurrentRuns: 5,
    runsPerDay: null,
    sandboxMinutesPerMonth: null,
    storageBytes: null,
    runners: null,
  },
  overrides: {},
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
  canEdit: false,
});

const sandboxes = (over: Record<string, unknown> = {}) => ({
  orgId: 'org_local',
  hosted: true,
  tier: 'run',
  effectiveTier: 'run',
  denseAllowed: true,
  classes: ['small', 'large'],
  warm: { supported: true, count: 3, target: 4 },
  active: 2,
  pending: 1,
  queuedRuns: 0,
  autoscaling: { wanted: 6, bound: 'quota', reason: 'hold' },
  dense: { pods: 1, ready: 1, runs: 3, runsPerPod: 8, maxPods: 2 },
  canChooseTier: true,
  canEditClass: false,
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().getOrgUsage!.mockResolvedValue(usage());
});

describe('Sandboxes on the usage page', () => {
  it('says in one sentence how runs get a sandbox, and keeps the pool state behind Details', async () => {
    calls().getOrgSandboxes!.mockResolvedValue(sandboxes());
    renderApp('/usage');
    const card = (await screen.findByText('Each run gets a sandbox of its own.')).closest(
      'div',
    )!.parentElement!;
    // Nothing of the pool in the way of the simple view.
    expect(screen.queryByText('Warm sandboxes')).toBeNull();
    expect(
      within(card).getByRole('button', { name: /Start runs faster in a shared sandbox/ }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    const row = (name: string) => screen.getByText(name).closest('tr')!;
    expect(within(row('Warm sandboxes')).getByText('3 ready, kept at 4')).toBeTruthy();
    expect(within(row('Active sandboxes')).getByText('2')).toBeTruthy();
    expect(within(row('Waiting for a node')).getByText('1')).toBeTruthy();
    expect(
      within(row('Pool sizing')).getByText(/wants 6, limited by the limit on active runs/),
    ).toBeTruthy();
    expect(
      within(row('Dense sandboxes')).getByText(
        /3 of 16 places used \(8 runs a pod, up to 2 pods\)/,
      ),
    ).toBeTruthy();
  });

  it('lets an administrator choose the shared sandbox, and go back', async () => {
    calls().getOrgSandboxes!.mockResolvedValue(sandboxes());
    calls().setOrgSandboxes!.mockResolvedValue(
      sandboxes({ tier: 'dense', effectiveTier: 'dense' }),
    );
    renderApp('/usage');
    const start = await screen.findByRole('button', {
      name: /Start runs faster in a shared sandbox/,
    });
    // The trade is said before it is made.
    expect(screen.getByText(/never share anything with another organisation/)).toBeTruthy();
    await userEvent.click(start);
    await waitFor(() =>
      expect(calls().setOrgSandboxes).toHaveBeenCalledWith({
        params: { orgId: 'org_local' },
        body: { tier: 'dense' },
      }),
    );
    expect(await screen.findByText(/share one sandbox, so they start faster/)).toBeTruthy();
    calls().setOrgSandboxes!.mockResolvedValue(sandboxes());
    await userEvent.click(screen.getByRole('button', { name: 'Give each run its own sandbox' }));
    await waitFor(() =>
      expect(calls().setOrgSandboxes).toHaveBeenLastCalledWith({
        params: { orgId: 'org_local' },
        body: { tier: 'run' },
      }),
    );
  });

  it('offers no switch where the platform does not offer the tier, and nothing where there are no sandboxes', async () => {
    calls().getOrgSandboxes!.mockResolvedValue(
      sandboxes({ denseAllowed: false, canChooseTier: false }),
    );
    renderApp('/usage');
    expect(await screen.findByText('Each run gets a sandbox of its own.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /shared sandbox/ })).toBeNull();
  });

  it('shows nothing on a deployment without sandboxes', async () => {
    calls().getOrgSandboxes!.mockResolvedValue(sandboxes({ hosted: false }));
    renderApp('/usage');
    await screen.findByText('Active runs');
    expect(screen.queryByText('Sandboxes')).toBeNull();
  });

  it('lets a platform administrator pick the class', async () => {
    calls().getOrgSandboxes!.mockResolvedValue(
      sandboxes({ canEditClass: true, sandboxClass: 'small' }),
    );
    calls().setOrgSandboxes!.mockResolvedValue(
      sandboxes({ canEditClass: true, sandboxClass: 'large' }),
    );
    renderApp('/usage');
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }));
    await choose(userEvent, await screen.findByLabelText('Sandbox class'), 'large');
    await waitFor(() =>
      expect(calls().setOrgSandboxes).toHaveBeenCalledWith({
        params: { orgId: 'org_local' },
        body: { sandboxClass: 'large' },
      }),
    );
  });
});
