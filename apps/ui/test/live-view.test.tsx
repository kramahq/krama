import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pace } from '@/components/live/use-playback';
import { apiMock, events, resetApi } from './api-mock';
import { decision, me, run } from './fixtures';
import { renderApp } from './render';
import {
  FINAL_DECISION,
  LEAD,
  WRITER,
  answered,
  awaiting,
  notePack,
  realItems,
  secondsIn,
} from './stage-fixtures';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const runs = () => apiMock.runs as Spies;
const decisions = () => apiMock.decisions as Spies;
const packs = () => apiMock.packs as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const caption = () => screen.getByTestId('caption').textContent;
const saved = { ...pace };

beforeEach(() => {
  resetApi();
  localStorage.clear();
  Object.assign(pace, saved);
  packs().get!.mockResolvedValue(notePack);
  runs().allActivity!.mockResolvedValue(page(realItems()));
  runs().decisions!.mockResolvedValue(page([FINAL_DECISION]));
  runs().get!.mockResolvedValue(awaiting());
});
afterEach(() => Object.assign(pace, saved));

const openLive = async () => {
  const utils = renderApp('/runs/run_1');
  await screen.findByRole('region', { name: 'Live view' });
  return utils;
};

describe('Live view: the switch', () => {
  it('opens on Live, and the choice is remembered', async () => {
    const user = userEvent.setup();
    const first = await openLive();
    expect(screen.getByRole('radio', { name: 'Live' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull();
    // The header is above both views.
    expect(screen.getByRole('heading', { name: 'Customer notifications' })).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Budget used' })).toBeTruthy();

    await user.click(screen.getByRole('radio', { name: 'Details' }));
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeTruthy();
    expect(localStorage.getItem('krama.runView')).toBe('details');
    expect(screen.queryByRole('region', { name: 'Live view' })).toBeNull();

    first.unmount();
    renderApp('/runs/run_1');
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Live' }));
    expect(await screen.findByRole('region', { name: 'Live view' })).toBeTruthy();
    expect(localStorage.getItem('krama.runView')).toBe('live');
  });

  it('shows the detail for a link that names a tab, whatever was chosen last', async () => {
    renderApp('/runs/run_1?tab=activity');
    expect(await screen.findByRole('tab', { name: 'Activity', selected: true })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Live view' })).toBeNull();
  });
});

describe('Live view: the stage', () => {
  it('shows every agent as a button that says who it is and what it is doing', async () => {
    await openLive();
    expect(await screen.findByRole('button', { name: 'Lead, idle' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Writer, idle' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'You, needed' })).toBeTruthy();
    const svg = screen.getByRole('img');
    expect(svg.getAttribute('aria-label')).toMatch(
      /Lead is idle\. Writer is idle\. You are needed\./,
    );
    expect(svg.querySelector('title')!.textContent).toBe(svg.getAttribute('aria-label'));
  });

  it('says the latest beat in a polite live region of its own', async () => {
    await openLive();
    expect(await screen.findByText('Lead needs you: Final approval')).toBeTruthy();
    expect(screen.getByTestId('caption').getAttribute('aria-live')).toBe('polite');
    expect(screen.getByText(/Moment 16 of 16/)).toBeTruthy();
  });

  it('writes the backend and the model, and lets a long name be cut with the whole name on hover', async () => {
    runs().allActivity!.mockResolvedValue(
      page([
        ...realItems(),
        {
          id: '000000999',
          at: secondsIn(90),
          type: 'tool_call',
          runId: 'run_1',
          agent: { id: 'a9', role: 'a-very-long-role-name-for-an-agent', backend: 'a2a-claude' },
          data: { raw: '{"tool":"Read","itemId":"z"}' },
        } as never,
      ]),
    );
    await openLive();
    const button = await screen.findByRole('button', {
      name: 'A very long role name for an agent, working',
    });
    expect(button.getAttribute('title')).toContain('A very long role name for an agent');
    expect(screen.getByText('A very long rol…')).toBeTruthy();
  });

  it('says the team is getting ready when nothing has happened yet', async () => {
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().allActivity!.mockResolvedValue(page([]));
    runs().decisions!.mockResolvedValue(page([]));
    await openLive();
    expect(await screen.findByText('The team is getting ready…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lead, working' })).toBeTruthy();
  });

  it('explains it when the activity cannot be loaded, and offers to try again', async () => {
    runs().allActivity!.mockRejectedValueOnce(
      new ApiError('The activity store is down', 500, {
        type: 'x',
        title: 'Server error',
        status: 500,
        code: 'internal',
      }),
    );
    renderApp('/runs/run_1');
    expect(await screen.findByText('Something went wrong')).toBeTruthy();
    expect(screen.getByText(/The activity store is down/)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Live view' })).toBeTruthy();
  });

  it('reads the team from the activity when the pack cannot be loaded', async () => {
    packs().get!.mockRejectedValue(
      new ApiError('Not found', 404, {
        type: 'x',
        title: 'Not found',
        status: 404,
        code: 'not_found',
      }),
    );
    await openLive();
    expect(await screen.findByRole('button', { name: 'Writer, idle' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lead, idle' })).toBeTruthy();
  });

  it('shows a sleeping run with a moon, a countdown to the wake time, and nothing pulsing', async () => {
    runs().get!.mockResolvedValue(
      awaiting({
        status: 'waiting',
        pendingDecisions: 0,
        wake: { at: new Date(Date.now() + 12 * 60_000 + 10_000).toISOString(), count: 1 } as never,
      }),
    );
    runs().allActivity!.mockResolvedValue(page(realItems().slice(0, 18)));
    runs().decisions!.mockResolvedValue(page([]));
    const { container } = await openLive();
    expect(await screen.findByText('Wakes in 12 min')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lead, sleeping' })).toBeTruthy();
    expect(container.querySelector('.stage-moon')).toBeTruthy();
    expect(container.querySelector('[data-state="working"]')).toBeNull();
    expect(caption()).toMatch(/^Sleeping for 1 min: check that note\.txt/);
  });

  it('shows a finished run calm, with the lead in the done tone', async () => {
    runs().get!.mockResolvedValue(
      run({ status: 'completed', pendingDecisions: 0, endedAt: secondsIn(100) }),
    );
    runs().decisions!.mockResolvedValue(page([answered()]));
    const { container } = await openLive();
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lead, done' })).toBeTruthy();
    expect(container.querySelector('[data-state="working"]')).toBeNull();
    expect(container.querySelector('.stage-line[data-talking]')).toBeNull();
  });

  it('moves dashes along the line of whoever is talking, towards the one listening', async () => {
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().decisions!.mockResolvedValue(page([]));
    runs().allActivity!.mockResolvedValue(page(realItems().slice(0, 6)));
    const user = userEvent.setup();
    const { container } = await openLive();
    await user.click(
      await screen.findByRole('button', { name: /Moment 3 of \d+: Lead hands Writer a task/ }),
    );
    const talking = container.querySelector('.stage-line[data-talking="true"]');
    expect(talking).toBeTruthy();
    // It starts at the lead, in the middle, and runs outwards to the writer.
    const [x, y] = talking!
      .getAttribute('d')!
      .match(/-?[\d.]+/g)!
      .map(Number) as [number, number];
    expect(Math.hypot(x - 450, y - 140)).toBeLessThan(60);
    expect(container.querySelectorAll('[data-talking="true"].stage-node')).toHaveLength(2);
  });

  it('follows new activity from the stream, showing each beat for a moment, in order', async () => {
    pace.dwellMs = 300;
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().decisions!.mockResolvedValue(page([]));
    await openLive();
    expect(await screen.findByText('Lead needs you: Final approval')).toBeTruthy();
    const call = (id: string, agent: typeof LEAD, tool: string, s: number) => ({
      id,
      type: 'activity.tool_call',
      at: secondsIn(s),
      runId: 'run_1',
      data: {
        kind: 'tool_call',
        agent,
        raw: JSON.stringify({ tool, server: 'krama', itemId: id }),
      },
    });
    act(() => {
      events.last!.onEvent(call('900', LEAD, 'get_budget', 200));
      events.last!.onEvent(call('901', WRITER, 'Read', 205));
    });
    // Both arrive at once; the first is shown, and the second after it has had its moment.
    expect(await screen.findByText('Lead checked the budget.')).toBeTruthy();
    expect(await screen.findByText('Writer is reading note.txt…')).toBeTruthy();
    expect(screen.getByText(/Moment 18 of 18/)).toBeTruthy();
  });

  it('skips to the newest when a burst would put it more than a few seconds behind', async () => {
    pace.dwellMs = 2000;
    pace.maxBehindMs = 3000;
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().decisions!.mockResolvedValue(page([]));
    await openLive();
    await screen.findByText('Lead needs you: Final approval');
    act(() => {
      for (let i = 0; i < 5; i++)
        events.last!.onEvent({
          id: `80${i}`,
          type: 'activity.message',
          at: secondsIn(200 + i * 5),
          runId: 'run_1',
          data: { kind: 'message', agent: LEAD, text: `Message ${i}` },
        });
    });
    await waitFor(() => expect(caption()).toBe('Lead: Message 4'));
  });
});

describe('Live view: motion and order', () => {
  it('sends dots along the line in the direction of the message', async () => {
    const user = userEvent.setup();
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().decisions!.mockResolvedValue(page([]));
    const { container } = await openLive();
    // Moment 7 is Writer handing back to Lead: the dots start at the writer, on the right.
    await user.click(
      await screen.findByRole('button', { name: /^Moment 7 of \d+: Writer hands back/ }),
    );
    const dots = container.querySelectorAll('.stage-dot animateMotion');
    expect(dots).toHaveLength(3);
    const [x] = dots[0]!
      .getAttribute('path')!
      .match(/-?[\d.]+/g)!
      .map(Number) as [number];
    expect(x).toBeGreaterThan(450);
    // And Lead asking Writer (moment 3) runs the other way.
    await user.click(screen.getByRole('button', { name: /^Moment 3 of \d+: Lead hands Writer/ }));
    const [x2] = container
      .querySelector('.stage-dot animateMotion')!
      .getAttribute('path')!
      .match(/-?[\d.]+/g)!
      .map(Number) as [number];
    expect(x2).toBeLessThan(550);
  });

  it('puts the speaker’s words in a bubble that changes with the beat', async () => {
    const user = userEvent.setup();
    const { container } = await openLive();
    await screen.findByText('Lead needs you: Final approval');
    expect(container.querySelector('.stage-bubble-text')!.textContent).toBe('Final approval');
    await user.click(screen.getByRole('button', { name: /^Moment 3 of \d+: Lead hands Writer/ }));
    expect(container.querySelector('.stage-bubble-text')!.textContent).toBe('a task: write');
  });

  it('offers Replay on a run that is still going, and returns to Live at the end', async () => {
    pace.replayMs = 5;
    runs().get!.mockResolvedValue(run({ status: 'running', pendingDecisions: 0 }));
    runs().decisions!.mockResolvedValue(page([]));
    const user = userEvent.setup();
    await openLive();
    await screen.findByText('Lead needs you: Final approval');
    await user.click(screen.getByRole('button', { name: 'Replay' }));
    // The replay steps through every event before it returns to Live; a loaded CI runner needs more than waitFor's 1 s.
    await waitFor(
      () =>
        expect(screen.getByRole('button', { name: 'Live' }).getAttribute('aria-pressed')).toBe(
          'true',
        ),
      { timeout: 60_000 },
    );
    expect(caption()).toBe('Lead needs you: Final approval');
  }, 90_000);

  it('shows the caption, then the timeline with its controls, then the question', async () => {
    await openLive();
    const card = await screen.findByRole('group', { name: 'A question for you' });
    const order = (a: Node, b: Node) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
    const stage = screen.getByTestId('stage');
    const cap = screen.getByTestId('caption');
    const timeline = screen.getByRole('group', { name: 'Timeline' });
    expect(order(stage, cap)).toBeTruthy();
    expect(order(cap, timeline)).toBeTruthy();
    expect(order(timeline, screen.getByRole('button', { name: 'Show as list' }))).toBeTruthy();
    expect(order(screen.getByRole('button', { name: 'Show as list' }), card)).toBeTruthy();
  });
});

describe('Live view: answering and details', () => {
  it('answers the open question where you are looking, with the call the Inbox makes', async () => {
    const user = userEvent.setup();
    await openLive();
    const card = await screen.findByRole('group', { name: 'A question for you' });
    expect(within(card).getByText('Final approval')).toBeTruthy();
    expect(
      within(card).getByRole('link', { name: 'Open in Inbox' }).getAttribute('href'),
    ).toContain('/inbox?id=dec_final');
    await user.click(within(card).getByRole('button', { name: 'Approve and complete' }));
    await waitFor(() =>
      expect(decisions().resolve).toHaveBeenCalledWith('dec_final', { optionId: 'approve' }),
    );
  });

  it('shows every open question, the final approval last, and says that approving skips the rest', async () => {
    runs().decisions!.mockResolvedValue(
      page([FINAL_DECISION, decision({ id: 'dec_q', title: 'Which name?' })]),
    );
    await openLive();
    const cards = await screen.findAllByRole('group', { name: 'A question for you' });
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByText('Which name?')).toBeTruthy();
    expect(within(cards[0]!).queryByText(/Completing the run/)).toBeNull();
    expect(within(cards[1]!).getByText('Final approval')).toBeTruthy();
    expect(
      within(cards[1]!).getByText('Another question is still open. Completing the run skips it.'),
    ).toBeTruthy();
  });

  it('asks for confirmation, and takes the note, before an answer that says no', async () => {
    const user = userEvent.setup();
    await openLive();
    const card = await screen.findByRole('group', { name: 'A question for you' });
    await user.click(within(card).getByRole('button', { name: 'Reject' }));
    expect(decisions().resolve).not.toHaveBeenCalled();
    await user.type(within(card).getByLabelText('Reason'), 'Not good enough');
    await user.click(within(card).getByRole('button', { name: 'Confirm: Reject' }));
    await waitFor(() =>
      expect(decisions().resolve).toHaveBeenCalledWith('dec_final', {
        optionId: 'reject',
        input: 'Not good enough',
      }),
    );
  });

  it('carries on after you answer: the card goes and your answer is the next thing said', async () => {
    const user = userEvent.setup();
    pace.dwellMs = 20;
    const { qc } = await openLive();
    await user.click(await screen.findByRole('button', { name: 'Approve and complete' }));
    // The server has recorded the answer: the shell's live stream refetches the run's decisions.
    runs().decisions!.mockResolvedValue(page([answered()]));
    await act(() => qc.invalidateQueries({ queryKey: ['run-decisions'] }));
    expect(await screen.findByText('You answered: Approve and complete.')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'A question for you' })).toBeNull();
  });

  it('opens a panel for an agent: its role, backend, model, what it is doing and its own activity', async () => {
    const user = userEvent.setup();
    await openLive();
    await user.click(await screen.findByRole('button', { name: 'Writer, idle' }));
    const panel = await screen.findByRole('dialog', { name: 'Writer' });
    expect(within(panel).getByText('claude')).toBeTruthy();
    expect(within(panel).getByText('claude-haiku-5-5')).toBeTruthy();
    expect(within(panel).getByLabelText('Doing now').textContent).toBe(
      'Writer is not doing anything right now.',
    );
    // Only the writer's rows, with the tool read from the recorded payload.
    expect(await within(panel).findByText(/^Read(ing)? a file$/)).toBeTruthy();
    expect(within(panel).queryByText('Planned the work')).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens your panel with the decisions of this run', async () => {
    const user = userEvent.setup();
    await openLive();
    await user.click(await screen.findByRole('button', { name: 'You, needed' }));
    const panel = await screen.findByRole('dialog', { name: 'You' });
    expect(within(panel).getByText('Final approval')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Approve and complete' })).toBeTruthy();
  });
});

describe('Live view: time', () => {
  beforeEach(() => {
    pace.replayMs = 600_000; // nothing moves by itself in these tests
    runs().get!.mockResolvedValue(
      run({ status: 'completed', pendingDecisions: 0, endedAt: secondsIn(100) }),
    );
    runs().decisions!.mockResolvedValue(page([answered()]));
  });

  it('opens a finished run on its last beat, and replays from the start with pause and speed', async () => {
    const user = userEvent.setup();
    await openLive();
    expect(await screen.findByText('Done.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Replay' }));
    expect(caption()).toBe('Lead checked the run status.');
    expect(screen.getByText(/Moment 1 of 18/)).toBeTruthy();
    const speed = screen.getByRole('radiogroup', { name: 'Replay speed' });
    await user.click(within(speed).getByRole('radio', { name: '4x' }));
    expect(within(speed).getByRole('radio', { name: '4x' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Pause replay' }));
    expect(screen.getByRole('button', { name: 'Resume replay' })).toBeTruthy();
    await user.keyboard('{ArrowRight}');
    expect(caption()).toBe('Lead is planning the work.');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(caption()).toBe('Lead checked the run status.');
  });

  it('plays on by itself at the replay pace, and rests on the last beat at the end', async () => {
    pace.replayMs = 5;
    const user = userEvent.setup();
    await openLive();
    await user.click(await screen.findByRole('button', { name: 'Replay' }));
    // Wait on the counter: the old caption lingers while it fades, so "Done." alone can match too early.
    expect(await screen.findByText(/Moment 18 of 18/, undefined, { timeout: 60_000 })).toBeTruthy();
    expect(await screen.findByText('Done.')).toBeTruthy();
  }, 90_000);

  it('shows the moment you click on the timeline, as it was, and Latest brings you back', async () => {
    const user = userEvent.setup();
    await openLive();
    await screen.findByText('Done.');
    await user.click(screen.getByRole('button', { name: /^Moment 9 of 18: Sleeping for 1 min/ }));
    expect(caption()).toMatch(/^Sleeping for 1 min/);
    expect(screen.getByRole('button', { name: 'Lead, sleeping' })).toBeTruthy();
    expect(screen.getByText(/not the latest/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Latest' }));
    expect(caption()).toBe('Done.');
  });

  it('steps with the arrow keys and starts a replay with space', async () => {
    const user = userEvent.setup();
    await openLive();
    await screen.findByText('Done.');
    screen.getByRole('region', { name: 'Live view' }).focus();
    await user.keyboard('{ArrowLeft}');
    expect(caption()).toBe('You answered: Approve and complete.');
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Pause replay' })).toBeTruthy();
  });

  it('on a run that is moving, lets you stop on a moment and go back to Live', async () => {
    runs().get!.mockResolvedValue(awaiting());
    runs().decisions!.mockResolvedValue(page([FINAL_DECISION]));
    const user = userEvent.setup();
    await openLive();
    await screen.findByText('Lead needs you: Final approval');
    const live = screen.getByRole('button', { name: 'Live' });
    expect(live.getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: /^Moment 2 of 16/ }));
    expect(caption()).toBe('Lead is planning the work.');
    expect(live.getAttribute('aria-pressed')).toBe('false');
    await user.click(live);
    expect(caption()).toBe('Lead needs you: Final approval');
  });
});

describe('Live view: the list', () => {
  it('shows the same beats as a plain ordered list, with the current one marked', async () => {
    const user = userEvent.setup();
    await openLive();
    await screen.findByText('Lead needs you: Final approval');
    await user.click(screen.getByRole('button', { name: 'Show as list' }));
    const list = screen.getByRole('list', { name: 'What happened' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(16);
    expect(items[0]!.textContent).toContain('Lead checked the run status.');
    expect(items[15]!.getAttribute('aria-current')).toBe('step');
    expect(screen.queryByRole('img')).toBeNull();
    await user.click(within(items[2]!).getByRole('button'));
    expect(caption()).toBe('Lead hands Writer a task (write).');
    await user.click(screen.getByRole('button', { name: 'Show as stage' }));
    expect(screen.getByRole('img')).toBeTruthy();
  });
});

// Keep the helpers imported for the shapes they stand for.
void [decision, me, WRITER];
