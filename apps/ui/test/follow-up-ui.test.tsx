import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, events, resetApi } from './api-mock';
import { decision, run } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const runs = () => apiMock.runs as Spies;
const sdk = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const ME = { type: 'user' as const, id: 'u_1', name: 'Priya' };
const LEAD = { id: 'agt_lead', role: 'orchestrator', backend: 'a2a-claude' };
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();

beforeEach(() => {
  resetApi();
  localStorage.clear();
  localStorage.setItem('krama.runView', 'details');
});

describe('asking a finished run for a change', () => {
  it('sends with Ctrl+Enter, clears the box and shows the run working again without a reload', async () => {
    const user = userEvent.setup();
    runs().get!.mockResolvedValue(run({ status: 'completed' }));
    const reopened = run({
      status: 'running',
      followUps: [{ text: 'Make the title bigger', by: ME, at: ago(1), phaseId: 'fu1' }],
    });
    sdk().followUpRun = vi.fn().mockImplementation(async () => {
      runs().get!.mockResolvedValue(reopened);
      return reopened;
    });
    renderApp('/runs/run_1');
    const box = await screen.findByPlaceholderText('Ask for a change…');
    expect(
      screen.getByText(/same team works on the same files, with \$30\.00 of the budget left/),
    ).toBeTruthy();
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(box, 'Make the title bigger{Enter}in the deck');
    // Enter alone is a new line.
    expect(sdk().followUpRun).not.toHaveBeenCalled();
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() =>
      expect(sdk().followUpRun).toHaveBeenCalledWith({
        params: { id: 'run_1' },
        body: { text: 'Make the title bigger\nin the deck' },
      }),
    );
    // The run is running now, so there is nothing to send to; what was asked shows as being worked on.
    await waitFor(() => expect(screen.queryByPlaceholderText('Ask for a change…')).toBeNull());
    const thread = screen.getByRole('list', { name: 'Changes you asked for' });
    expect(within(thread).getByText('Make the title bigger')).toBeTruthy();
    expect(within(thread).getByText('Working on this')).toBeTruthy();
    expect(within(thread).getByText('Priya')).toBeTruthy();
  });

  it('keeps the words and says why when it fails', async () => {
    const user = userEvent.setup();
    runs().get!.mockResolvedValue(run({ status: 'completed' }));
    sdk().followUpRun = vi
      .fn()
      .mockRejectedValue(new ApiError('Only a completed run can take a follow-up', 409));
    renderApp('/runs/run_1');
    const box = (await screen.findByPlaceholderText('Ask for a change…')) as HTMLTextAreaElement;
    await user.type(box, 'Bigger title');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Not sent. Only a completed run can take a follow-up',
    );
    expect(box.value).toBe('Bigger title');
  });

  it('shows earlier changes in order, and explains a spent budget instead of offering to send', async () => {
    const done = run({
      status: 'completed',
      followUps: [
        { text: 'First change', by: ME, at: ago(600), phaseId: 'fu1' },
        { text: 'Second change', by: ME, at: ago(300), phaseId: 'fu2' },
      ],
    });
    done.budget = { ...done.budget, spent: { amount: 40, currency: 'USD' } };
    runs().get!.mockResolvedValue(done);
    renderApp('/runs/run_1');
    const thread = await screen.findByRole('list', { name: 'Changes you asked for' });
    expect(
      within(thread)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([expect.stringContaining('First change'), expect.stringContaining('Second change')]);
    expect(screen.getByText(/used its whole budget of \$40\.00/)).toBeTruthy();
    expect(screen.queryByPlaceholderText('Ask for a change…')).toBeNull();
  });

  it('is not offered on a run that has not completed', async () => {
    runs().get!.mockResolvedValue(run({ status: 'failed' }));
    renderApp('/runs/run_1');
    await screen.findByText('This run failed');
    expect(screen.queryByPlaceholderText('Ask for a change…')).toBeNull();
  });

  it('is offered under the files in the Live view too', async () => {
    localStorage.setItem('krama.runView', 'live');
    runs().get!.mockResolvedValue(run({ status: 'completed' }));
    renderApp('/runs/run_1');
    expect(await screen.findByPlaceholderText('Ask for a change…')).toBeTruthy();
  });
});

describe('the line that says what is going on', () => {
  const note = (id: string, s: number, text: string) => ({
    id,
    at: ago(s),
    type: 'message' as const,
    runId: 'run_1',
    agent: LEAD,
    text,
  });

  it('shows the lead’s newest note under the header, and follows new ones live', async () => {
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().allActivity!.mockResolvedValue(
      page([note('a1', 60, 'The writer is drafting the outline.')]),
    );
    renderApp('/runs/run_1');
    const line = await screen.findByText('The writer is drafting the outline.');
    expect(line.closest('[role="status"]')!.textContent).toContain('Lead');
    act(() =>
      events.last!.onEvent({
        id: 'e2',
        type: 'activity.message',
        at: ago(1),
        runId: 'run_1',
        data: { kind: 'message', agent: LEAD, text: 'The designer is building the slide.' },
      }),
    );
    expect(await screen.findByText('The designer is building the slide.')).toBeTruthy();
    expect(screen.queryByText('The writer is drafting the outline.')).toBeNull();
  });

  it('stays out of the way while a decision waits', async () => {
    runs().get!.mockResolvedValue(run({ status: 'awaiting_decision', pendingDecisions: 1 }));
    runs().decisions!.mockResolvedValue(
      page([decision({ id: 'dec_z', title: 'Approve the plan' })]),
    );
    runs().allActivity!.mockResolvedValue(page([note('a1', 60, 'I will ask you to approve it.')]));
    renderApp('/runs/run_1');
    await screen.findByText('This run is waiting for you');
    expect(screen.queryByText('I will ask you to approve it.')).toBeNull();
  });

  it('shares one connection between the line and the Activity tab, which shows the note as a row of its own', async () => {
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().allActivity!.mockResolvedValue(page([note('a1', 60, 'Planning the work.')]));
    renderApp('/runs/run_1?tab=activity');
    await waitFor(() => expect(screen.getAllByText('Planning the work.')).toHaveLength(2));
    expect(events.open.mock.calls.filter(([t]) => String(t) === 'run:run_1')).toHaveLength(1);
  });
});
