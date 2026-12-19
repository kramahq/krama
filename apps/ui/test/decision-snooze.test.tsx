import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { decision, run } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const decisions = () => apiMock.decisions as Spies;
const runs = () => apiMock.runs as Spies;
const sdk = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const link = { href: '/x', method: 'POST' as const };
const hour = 3_600_000;

beforeEach(() => {
  resetApi();
  localStorage.clear();
  localStorage.setItem('krama.runView', 'details');
});

describe('snoozing a decision', () => {
  it('sends the preset time, then the inbox asks without it and the card says it is snoozed', async () => {
    const user = userEvent.setup();
    const open = decision({ links: { defer: link, reassign: link } });
    let until = '';
    decisions().list!.mockImplementation(async (q: { deferred?: boolean }) =>
      page(q.deferred ? [] : [open]),
    );
    sdk().deferDecision = vi
      .fn()
      .mockImplementation(async ({ body }: { body: { until: string } }) => {
        until = body.until;
        decisions().list!.mockImplementation(async (q: { deferred?: boolean }) =>
          page(q.deferred ? [{ ...open, deferredUntil: until }] : []),
        );
        return { ...open, deferredUntil: until };
      });
    renderApp('/inbox?id=dec_1');
    await user.click(await screen.findByRole('button', { name: 'Snooze' }));
    const before = Date.now();
    await user.click(screen.getByRole('menuitem', { name: /For 1 hour/ }));
    await waitFor(() => expect(sdk().deferDecision).toHaveBeenCalled());
    const call = sdk().deferDecision!.mock.calls[0]![0] as {
      params: { id: string };
      body: { until: string };
    };
    expect(call.params).toEqual({ id: 'dec_1' });
    expect(Math.abs(Date.parse(call.body.until) - (before + hour))).toBeLessThan(5_000);
    expect(await screen.findByText(/^Snoozed until/)).toBeTruthy();
    // The default list asked for what is not snoozed, and the snoozed ones are counted apart.
    expect(decisions().list).toHaveBeenCalledWith(
      expect.objectContaining({ status: ['pending'], deferred: false }),
      expect.anything(),
    );
    expect(await screen.findByRole('button', { name: 'Snoozed (1)' })).toBeTruthy();
  });

  it('shows the server message when snoozing is refused', async () => {
    const user = userEvent.setup();
    decisions().list!.mockResolvedValue(page([decision({ links: { defer: link } })]));
    sdk().deferDecision = vi
      .fn()
      .mockRejectedValue(new ApiError('Choose a time before the deadline', 422));
    renderApp('/inbox?id=dec_1');
    await user.click(await screen.findByRole('button', { name: 'Snooze' }));
    await user.click(screen.getByRole('menuitem', { name: /For 1 hour/ }));
    expect(await screen.findByText('Choose a time before the deadline')).toBeTruthy();
  });

  it('offers no time that lands after the deadline, and no Snooze without the link', async () => {
    const user = userEvent.setup();
    const soon = new Date(Date.now() + 2 * hour).toISOString();
    decisions().list!.mockResolvedValue(
      page([decision({ deadline: soon, links: { defer: link } })]),
    );
    const { unmount } = renderApp('/inbox?id=dec_1');
    await user.click(await screen.findByRole('button', { name: 'Snooze' }));
    expect(screen.getByRole('menuitem', { name: /For 1 hour/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /tomorrow/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /next week/ })).toBeNull();
    unmount();

    decisions().list!.mockResolvedValue(page([decision()]));
    renderApp('/inbox?id=dec_1');
    await screen.findByRole('heading', { name: 'Validate the plan' });
    expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull();
  });

  it('shows a snoozed decision as still answerable', async () => {
    const until = new Date(Date.now() + 5 * hour).toISOString();
    decisions().list!.mockImplementation(async (q: { deferred?: boolean }) =>
      page(q.deferred ? [decision({ deferredUntil: until })] : []),
    );
    renderApp('/inbox?id=dec_1');
    expect(await screen.findByText(/^Snoozed until/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Approve/ })).toBeTruthy();
  });
});

describe('handing a decision to someone else', () => {
  it('sends people, roles and the note, and says why when it is refused', async () => {
    const user = userEvent.setup();
    localStorage.removeItem('krama.runView');
    runs().get!.mockResolvedValue(run({ status: 'awaiting_decision' }));
    runs().decisions!.mockResolvedValue(
      page([decision({ assignees: { roles: ['approver'] }, links: { reassign: link } })]),
    );
    sdk().reassignDecision = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('Forbidden', 403))
      .mockResolvedValue(decision());
    renderApp('/runs/run_1');
    const card = await screen.findByRole('group', { name: 'A question for you' });
    await user.click(within(card).getByRole('button', { name: 'More options' }));
    expect(within(card).getByText('With the approver role now')).toBeTruthy();
    await user.type(within(card).getByLabelText(/People/), 'u_2, u_3');
    await user.type(within(card).getByLabelText(/Roles/), 'operator');
    await user.type(within(card).getByLabelText(/Note/), 'You know this one');
    await user.click(within(card).getByRole('button', { name: 'Hand over' }));
    expect((await within(card).findByRole('alert')).textContent).toBe(
      'Only someone this decision is assigned to, or an operator, can hand it on',
    );
    await user.click(within(card).getByRole('button', { name: 'Hand over' }));
    await waitFor(() => expect(sdk().reassignDecision).toHaveBeenCalledTimes(2));
    expect(sdk().reassignDecision).toHaveBeenLastCalledWith({
      params: { id: 'dec_1' },
      body: { users: ['u_2', 'u_3'], roles: ['operator'], note: 'You know this one' },
    });
  });
});

describe('resuming a run', () => {
  it('plain Resume sends no note, Resume with a note sends it', async () => {
    const user = userEvent.setup();
    runs().get!.mockResolvedValue(run({ status: 'paused' }));
    sdk().resumeRun = vi.fn().mockResolvedValue(run());
    renderApp('/runs/run_1');
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(runs().resume).toHaveBeenCalledWith('run_1'));
    expect(sdk().resumeRun).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Resume with a note' }));
    await user.type(screen.getByLabelText(/Note for the lead/), 'Use the new logo');
    const buttons = screen.getAllByRole('button', { name: 'Resume' });
    await user.click(buttons[buttons.length - 1]!);
    await waitFor(() =>
      expect(sdk().resumeRun).toHaveBeenCalledWith({
        params: { id: 'run_1' },
        body: { context: 'Use the new logo' },
      }),
    );
  });

  it('an empty note is a plain resume', async () => {
    const user = userEvent.setup();
    runs().get!.mockResolvedValue(run({ status: 'interrupted' }));
    sdk().resumeRun = vi.fn();
    renderApp('/runs/run_1');
    await user.click(await screen.findByRole('button', { name: 'Resume with a note' }));
    const buttons = screen.getAllByRole('button', { name: 'Resume' });
    await user.click(buttons[buttons.length - 1]!);
    await waitFor(() => expect(runs().resume).toHaveBeenCalledWith('run_1'));
    expect(sdk().resumeRun).not.toHaveBeenCalled();
  });
});
