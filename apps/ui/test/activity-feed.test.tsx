import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, events, resetApi } from './api-mock';
import { run } from './fixtures';
import { renderApp } from './render';
import { WRITER, awaiting, notePack, realItems, secondsIn } from './stage-fixtures';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const runs = () => apiMock.runs as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });

beforeEach(() => {
  resetApi();
  localStorage.clear();
  (apiMock.packs as Spies).get!.mockResolvedValue(notePack);
  runs().allActivity!.mockResolvedValue(page(realItems()));
  runs().get!.mockResolvedValue(awaiting());
});

const openActivity = async () => {
  renderApp('/runs/run_1?tab=activity');
  return screen.findByText('Wrote note.txt');
};

describe('the Activity tab', () => {
  it('shows one row per action in plain words, and opens one to its output and its raw event', async () => {
    const user = userEvent.setup();
    await openActivity();
    expect(screen.queryByText(/got a result from/)).toBeNull();
    expect(screen.queryByText('trace.lifecycle')).toBeNull();
    expect(screen.getByText('Wrote note.txt')).toBeTruthy();

    const ask = screen.getAllByRole('button', { name: /Asked Writer to write/ })[1]!;
    await user.click(ask);
    expect(ask.getAttribute('aria-expanded')).toBe('true');
    const panel = document.getElementById(ask.getAttribute('aria-controls')!)!;
    expect(within(panel).getByText('Answer')).toBeTruthy();
    expect(
      within(panel).getByText('Tea is a comforting drink made by steeping leaves in hot water.'),
    ).toBeTruthy();
    // The raw payload is a further step, for an administrator.
    const raw = within(panel).getByRole('button', { name: 'Raw events' });
    expect(raw.getAttribute('aria-expanded')).toBe('false');
    await user.click(raw);
    expect(raw.getAttribute('aria-expanded')).toBe('true');
    expect(within(panel).getByText(/"itemId": "toolu_ask2"/)).toBeTruthy();
  });

  it('keeps the plumbing behind "Technical steps", and the kind filters still work', async () => {
    const user = userEvent.setup();
    await openActivity();
    expect(screen.queryByText(/Load(ed|ing) its tools/)).toBeNull();
    expect(screen.queryByText('Started')).toBeNull();
    const technical = screen.getByRole('button', { name: /Technical steps/ });
    await user.click(technical);
    expect(screen.getByText(/Load(ed|ing) its tools/)).toBeTruthy();
    expect(screen.getAllByText('Started').length).toBeGreaterThan(0);
    await user.click(technical);

    await user.click(screen.getByRole('button', { name: 'Thinking' }));
    expect(screen.getByText('I will allow it.')).toBeTruthy();
    expect(screen.queryByText(/Plann(ed|ing) the work/)).toBeNull();
  });

  it('joins a result that arrives later to the call already on screen', async () => {
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    await openActivity();
    const send = (id: string, kind: string, s: number, raw: object) =>
      events.last!.onEvent({
        id,
        type: `activity.${kind}`,
        at: secondsIn(s),
        runId: 'run_1',
        data: { kind, agent: WRITER, raw: JSON.stringify(raw) },
      });
    act(() =>
      send('950', 'tool_call', 200, {
        toolKind: 'shell',
        command: 'npm test -- --run',
        itemId: 'sh9',
      }),
    );
    const row = await screen.findByRole('button', { name: /Running a command/ });
    expect(within(row).getByText('npm test -- --run')).toBeTruthy();
    expect(within(row).getByText('Working')).toBeTruthy();
    act(() =>
      send('951', 'tool_result', 203, {
        itemId: 'sh9',
        output: 'Tests: 3 failed',
        status: 'failed',
      }),
    );
    const done = await screen.findByRole('button', { name: /Ran a command/ });
    expect(within(done).getByText('Failed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Running a command/ })).toBeNull();
  });
});
