import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { me, packs, run } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;

const usage = (over: Record<string, unknown> = {}) => ({
  orgId: 'org_local',
  limits: {
    concurrentRuns: 5,
    runsPerDay: 100,
    sandboxMinutesPerMonth: null,
    storageBytes: 2_000_000_000,
    runners: null,
  },
  overrides: { concurrentRuns: 5 },
  usage: {
    concurrentRuns: 5,
    runsPerDay: 20,
    sandboxMinutesPerMonth: 0,
    storageBytes: 500_000_000,
    runners: 2,
  },
  queuedRuns: 2,
  period: { day: '2026-12-16', month: '2026-12' },
  storageCovers: ['artifacts'],
  canEdit: false,
  ...over,
});

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

describe('Usage & limits', () => {
  it('shows each quota with its number, says what is waiting, and keeps the detail behind a button', async () => {
    calls().getOrgUsage!.mockResolvedValue(usage());
    renderApp('/usage');
    const active = (await screen.findByText('Active runs')).closest('li')!;
    expect(within(active).getByText('5')).toBeTruthy();
    expect(within(active).getByText(/of 5/)).toBeTruthy();
    const storage = screen.getByText('Storage').closest('li')!;
    expect(within(storage).getByText('500 MB')).toBeTruthy();
    expect(within(storage).getByText(/of 2\.0? GB|of 2 GB/)).toBeTruthy();
    expect(
      within(screen.getByText('Connected runners').closest('li')!).getByText(/no limit/),
    ).toBeTruthy();
    expect(screen.getByText(/2 runs are waiting for a free slot/)).toBeTruthy();
    // The low-level view is one click away, not in the way.
    expect(screen.queryByText('concurrentRuns')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('concurrentRuns')).toBeTruthy();
    expect(screen.getByText('set for this organisation')).toBeTruthy();
    expect(screen.getByText(/Storage covers artifacts only/)).toBeTruthy();
    expect(calls().getOrgUsage).toHaveBeenCalledWith({ params: { orgId: 'org_local' } });
    // Not a platform administrator: nothing to change.
    expect(screen.queryByRole('button', { name: /Change limits/ })).toBeNull();
  });

  it('lets a platform administrator set a limit, lift one, or follow the default', async () => {
    calls().getOrgUsage!.mockResolvedValue(usage({ canEdit: true }));
    calls().setOrgQuotas!.mockResolvedValue(usage({ canEdit: true, overrides: { runners: null } }));
    renderApp('/usage');
    await userEvent.click(await screen.findByRole('button', { name: /Change limits/ }));
    await userEvent.type(screen.getByLabelText('Runs today'), '40');
    const runners = screen.getByLabelText('Connected runners').closest('div')!;
    await userEvent.click(within(runners).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(calls().setOrgQuotas).toHaveBeenCalled());
    expect(calls().setOrgQuotas).toHaveBeenCalledWith({
      params: { orgId: 'org_local' },
      body: { limits: { concurrentRuns: 5, runsPerDay: 40, runners: null } },
    });
  });

  it('is not in the menu for anyone but an administrator', async () => {
    (apiMock.me as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...me,
      roles: ['requester'],
      organizations: [{ orgId: 'org_local', roles: ['requester'] }],
    });
    renderApp('/runs');
    await screen.findByText('Runs', { selector: 'h1' });
    expect(screen.queryByRole('link', { name: /Usage & limits/ })).toBeNull();
  });

  it('is in the menu for an administrator', async () => {
    renderApp('/runs');
    expect(await screen.findByRole('link', { name: /Usage & limits/ })).toBeTruthy();
  });
});

describe('a run that waits, and a run that is refused', () => {
  it('tells the person in plain words that the run is queued, and why', async () => {
    const message =
      'Your organisation is at its limit of 5 active runs; this one starts when one finishes.';
    (apiMock.runs as Spies).get!.mockResolvedValue(
      run({ id: 'run_q' as never, status: 'queued', statusReason: message }),
    );
    renderApp('/runs/run_q');
    expect(await screen.findByText('This run is waiting for a free slot')).toBeTruthy();
    expect(screen.getByText(new RegExp(message.replace(/[.;]/g, '\\$&')))).toBeTruthy();
    expect(screen.getByText(/You do not need to do anything/)).toBeTruthy();
  });

  it('says a new run was queued, and takes the person to it', async () => {
    const message =
      'Your organisation is at its limit of 5 active runs; this one starts when one finishes.';
    (apiMock.runs as Spies).create!.mockResolvedValue(
      run({ id: 'run_q' as never, status: 'queued', statusReason: message }),
    );
    (apiMock.runs as Spies).get!.mockResolvedValue(
      run({ id: 'run_q' as never, status: 'queued', statusReason: message }),
    );
    renderApp('/runs/new');
    await userEvent.type(
      await screen.findByLabelText('What should the team do?'),
      'Write the notes',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
    expect(await screen.findByText('Your run is queued')).toBeTruthy();
    expect(
      (await screen.findAllByText(new RegExp('limit of 5 active runs'))).length,
    ).toBeGreaterThan(0);
  });

  it("shows the server's sentence when the organisation is at a hard limit", async () => {
    const detail =
      'Your organisation has reached its limit of 100 runs a day. Try again tomorrow, or ask an administrator to raise the limit.';
    (apiMock.runs as Spies).create!.mockRejectedValue(
      new ApiError(detail, 403, {
        type: 'x',
        title: 'Forbidden',
        status: 403,
        code: 'quota_exceeded',
        detail,
      } as never),
    );
    renderApp('/runs/new');
    await userEvent.type(
      await screen.findByLabelText('What should the team do?'),
      'Write the notes',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
    expect(await screen.findByText('Your organisation is at a limit')).toBeTruthy();
    expect(screen.getByText(detail)).toBeTruthy();
  });
});

void packs;
