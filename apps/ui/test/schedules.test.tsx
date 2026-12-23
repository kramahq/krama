import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { browserZone } from '@/lib/schedule';
import { apiMock, resetApi } from './api-mock';
import { capabilities, inFuture, run, schedule } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const problem = (status: number, errors?: { field: string; message: string }[]) =>
  new ApiError('The body is not valid', status, {
    type: 'x',
    title: 'Invalid',
    status,
    code: status === 422 ? 'validation_failed' : 'conflict',
    ...(errors ? { errors } : {}),
  });

beforeEach(() => {
  resetApi();
  localStorage.clear();
});

const several = [
  schedule({ id: 'sch_a', name: 'Active one' }),
  schedule({
    id: 'sch_b',
    name: 'Paused one',
    status: 'paused',
    nextFireAt: undefined as never,
    trigger: { type: 'interval', everySeconds: 900 },
  }),
  schedule({
    id: 'sch_c',
    name: 'Proposed one',
    status: 'proposed',
    nextFireAt: undefined as never,
    lastRun: undefined as never,
    trigger: { type: 'webhook', url: '/api/v1/triggers/webhooks/sch_c', secretRef: 'hook' },
  }),
  schedule({ id: 'sch_d', name: 'Broken one', status: 'error', nextFireAt: undefined as never }),
  schedule({
    id: 'sch_e',
    name: 'Spent one',
    status: 'budget_exhausted',
    nextFireAt: undefined as never,
    trigger: { type: 'once', at: inFuture(600) },
  }),
];
const rowOf = (name: string) => screen.getByText(name).closest('li')!;

describe('Schedules list', () => {
  beforeEach(() => calls().listSchedules!.mockResolvedValue(page(several)));

  it('shows each status in words, the trigger in plain words, and when it runs next', async () => {
    renderApp('/schedules');
    await screen.findByText('Active one');
    expect(within(rowOf('Active one')).getByText('Active')).toBeTruthy();
    expect(within(rowOf('Active one')).getByText('Cron 0 9 * * 1-5 · Europe/London')).toBeTruthy();
    expect(within(rowOf('Active one')).getByText(/Next run in \d+ hr/)).toBeTruthy();
    expect(await within(rowOf('Active one')).findByText(/^AI-DLC · payments/)).toBeTruthy();
    expect(within(rowOf('Active one')).getByRole('link', { name: /Completed/ })).toBeTruthy();
    expect(within(rowOf('Paused one')).getByText('Paused')).toBeTruthy();
    expect(within(rowOf('Paused one')).getByText('every 15 min')).toBeTruthy();
    expect(within(rowOf('Proposed one')).getByText('Proposed')).toBeTruthy();
    expect(within(rowOf('Proposed one')).getByText('Webhook')).toBeTruthy();
    expect(within(rowOf('Proposed one')).getByText('Not run yet')).toBeTruthy();
    expect(within(rowOf('Broken one')).getByText('Error')).toBeTruthy();
    expect(within(rowOf('Spent one')).getByText('Budget used up')).toBeTruthy();
    expect(within(rowOf('Spent one')).getByText(/^once at /)).toBeTruthy();
  });

  it('filters by status, with counts', async () => {
    const user = userEvent.setup();
    renderApp('/schedules');
    await screen.findByText('Active one');
    expect(screen.getByRole('radio', { name: /Needs attention\s*2/ })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: /^Paused/ }));
    await waitFor(() => expect(screen.queryByText('Active one')).toBeNull());
    expect(screen.getByText('Paused one')).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: /Needs attention/ }));
    expect(await screen.findByText('Broken one')).toBeTruthy();
    expect(screen.getByText('Spent one')).toBeTruthy();
  });

  it('pauses an active schedule, resumes a paused one, and runs one now', async () => {
    const user = userEvent.setup();
    renderApp('/schedules');
    await screen.findByText('Active one');
    await user.click(screen.getByRole('button', { name: 'Pause: Active one' }));
    await waitFor(() =>
      expect(calls().pauseSchedule).toHaveBeenCalledWith({ params: { id: 'sch_a' } }),
    );
    expect(await screen.findByText('Schedule paused')).toBeTruthy();
    // It happened at once, with no question first, and can be taken back.
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Resume: Paused one' }));
    await waitFor(() =>
      expect(calls().resumeSchedule).toHaveBeenCalledWith({ params: { id: 'sch_b' } }),
    );

    await user.click(screen.getByRole('button', { name: 'Run now: Active one' }));
    await waitFor(() =>
      expect(calls().fireSchedule).toHaveBeenCalledWith({ params: { id: 'sch_a' } }),
    );
    expect(await screen.findByText('Run started')).toBeTruthy();
    // A schedule that is neither active nor proposed is resumed, not paused.
    expect(screen.queryByRole('button', { name: 'Pause: Paused one' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume: Broken one' })).toBeTruthy();
  });

  it('says why a run could not start', async () => {
    const user = userEvent.setup();
    calls().fireSchedule!.mockRejectedValue(problem(409));
    renderApp('/schedules');
    await user.click(await screen.findByRole('button', { name: 'Run now: Active one' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not start a run');
  });

  it('taking back a pause resumes the schedule', async () => {
    const user = userEvent.setup();
    renderApp('/schedules');
    await user.click(await screen.findByRole('button', { name: 'Pause: Active one' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(calls().resumeSchedule).toHaveBeenCalledWith({ params: { id: 'sch_a' } }),
    );
    expect(await screen.findByText('Undone')).toBeTruthy();
  });

  it('deletes at once with no question, and Undo brings the schedule back without deleting it', async () => {
    const user = userEvent.setup();
    renderApp('/schedules');
    await user.click(await screen.findByRole('button', { name: 'Delete: Active one' }));
    // No dialog: the schedule is gone from the list and the toast says so.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('Schedule deleted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete: Active one' })).toBeNull();
    // It is held, not yet deleted: closing the tab now would keep it.
    expect(calls().deleteSchedule).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('button', { name: 'Delete: Active one' })).toBeTruthy();
    expect(calls().deleteSchedule).not.toHaveBeenCalled();
  });

  it('sends the delete when the toast is dismissed, and says if the server refuses', async () => {
    const user = userEvent.setup();
    calls().deleteSchedule!.mockRejectedValue(problem(409));
    renderApp('/schedules');
    await user.click(await screen.findByRole('button', { name: 'Delete: Active one' }));
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(calls().deleteSchedule).toHaveBeenCalledWith({ params: { id: 'sch_a' } }),
    );
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not delete the schedule',
    );
    // It comes back, because it was not deleted.
    expect(await screen.findByRole('button', { name: 'Delete: Active one' })).toBeTruthy();
  });

  it('says a proposed schedule waits in the Inbox, and offers no Run now, Pause or Resume', async () => {
    renderApp('/schedules');
    await screen.findByText('Proposed one');
    const row = rowOf('Proposed one');
    expect(within(row).getByText('Waiting for your confirmation in the Inbox.')).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'Open the Inbox' }).getAttribute('href')).toBe(
      '/inbox',
    );
    expect(within(row).queryByRole('button', { name: /Run now/ })).toBeNull();
    expect(within(row).queryByRole('button', { name: /Pause|Resume/ })).toBeNull();
    expect(within(row).getByRole('button', { name: 'Delete: Proposed one' })).toBeTruthy();
  });

  it('has an empty state with a way to start', async () => {
    calls().listSchedules!.mockResolvedValue(page([]));
    renderApp('/schedules');
    expect(await screen.findByText('No schedules yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create your first schedule' })).toBeTruthy();
  });
});

describe('Schedule detail', () => {
  it('shows the fields, policies, budget, instructions and the runs it started', async () => {
    calls().listScheduleRuns!.mockResolvedValue(
      page([run({ id: 'run_9', title: 'Dependency run', status: 'completed' })]),
    );
    renderApp('/schedules/sch_1');
    expect(await screen.findByRole('heading', { name: 'Nightly check' })).toBeTruthy();
    expect(screen.getByText('Check the dependencies')).toBeTruthy();
    expect(screen.getByText('Skip it while the last run is still going')).toBeTruthy();
    expect(screen.getByText('Run once when the server is back')).toBeTruthy();
    expect(screen.getByText('$5.00')).toBeTruthy();
    const link = await screen.findByRole('link', { name: /Dependency run/ });
    expect(link.getAttribute('href')).toBe('/runs/run_9');
    expect(calls().listScheduleRuns).toHaveBeenCalledWith(
      expect.objectContaining({ params: { id: 'sch_1' } }),
    );
    expect(screen.queryByText('Webhook')).toBeNull();
  });

  it('says when it has started nothing yet', async () => {
    renderApp('/schedules/sch_1');
    expect(await screen.findByText('This schedule has not started a run yet.')).toBeTruthy();
  });

  it('explains how to call a webhook, by name of secret and headers, and shows no secret', async () => {
    calls().getSchedule!.mockResolvedValue(
      schedule({
        id: 'sch_w',
        name: 'On push',
        trigger: {
          type: 'webhook',
          url: '/api/v1/triggers/webhooks/sch_w',
          secretRef: 'github-hook',
        },
        nextFireAt: undefined as never,
      }),
    );
    renderApp('/schedules/sch_w');
    expect(await screen.findByText('/api/v1/triggers/webhooks/sch_w')).toBeTruthy();
    expect(screen.getByText('github-hook')).toBeTruthy();
    expect(screen.getByText('x-krama-signature')).toBeTruthy();
    expect(screen.getByText('x-krama-timestamp')).toBeTruthy();
    expect(screen.getByText(/value is never shown here/)).toBeTruthy();
  });

  it('deletes from the detail page and goes back to the list', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/schedules/sch_1');
    await user.click(await screen.findByRole('button', { name: 'Delete: Nightly check' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/schedules'));
    expect(await screen.findByText('Schedule deleted')).toBeTruthy();
  });

  it('shows a proposed schedule’s note and not its Run now', async () => {
    calls().getSchedule!.mockResolvedValue(
      schedule({ status: 'proposed', nextFireAt: undefined as never }),
    );
    renderApp('/schedules/sch_1');
    expect(await screen.findByText('Waiting for your confirmation in the Inbox.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Run now/ })).toBeNull();
  });
});

describe('New schedule', () => {
  async function fillBasics(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText('Name'), 'Weekday report');
    await user.type(screen.getByLabelText('What should the team do?'), 'Summarise yesterday');
  }

  it('starts with a budget that is really there, and says what is still missing', async () => {
    const user = userEvent.setup();
    renderApp('/schedules/new');
    const budget = await screen.findByLabelText('Budget per run (USD)');
    expect(budget).toHaveProperty('value', '5');
    expect(budget).toHaveProperty('required', true);
    expect(
      screen.getByText(/To create the schedule, add a name, what the team should do/),
    ).toBeTruthy();
    await user.clear(budget);
    expect(screen.getByText('Enter the most one run may spend, above 0.')).toBeTruthy();
    expect(screen.getByText(/a budget per run above 0/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create schedule' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('creates a cron schedule, previews its next times, and opens it', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/schedules/new');
    await fillBasics(user);
    const create = screen.getByRole('button', { name: 'Create schedule' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true); // no trigger yet
    await user.type(screen.getByLabelText('Cron expression'), '0 9 * * 1-5');
    expect((screen.getByLabelText('Time zone') as HTMLInputElement).value).toBe(browserZone());

    const times = await screen.findByRole('list', { name: 'Next fire times' });
    expect(within(times).getAllByRole('listitem')).toHaveLength(3);
    await waitFor(() =>
      expect(calls().previewSchedule).toHaveBeenLastCalledWith({
        body: {
          trigger: { type: 'cron', expression: '0 9 * * 1-5', timezone: browserZone() },
          count: 5,
        },
      }),
    );
    // Typing letter by letter did not ask once per letter.
    expect(calls().previewSchedule!.mock.calls.length).toBeLessThan(4);

    expect(create.disabled).toBe(false);
    await user.click(create);
    await waitFor(() =>
      expect(calls().createSchedule).toHaveBeenCalledWith({
        body: {
          name: 'Weekday report',
          pack: { id: 'pack_a', pin: 'latest' },
          trigger: { type: 'cron', expression: '0 9 * * 1-5', timezone: browserZone() },
          input: { text: 'Summarise yesterday' },
          policies: { overlap: 'skip', missedFire: 'catch_up', maxConcurrent: 1 },
          budget: { perRun: { amount: 5, currency: 'USD' } },
        },
      }),
    );
    expect(await screen.findByText('Schedule created')).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe('/schedules/sch_new'));
  });

  it('sends the chosen pack, policies and an interval in seconds', async () => {
    const user = userEvent.setup();
    renderApp('/schedules/new');
    await fillBasics(user);
    await user.selectOptions(screen.getByLabelText('Pack'), 'pack_b');
    await user.selectOptions(screen.getByLabelText('If the last run is still going'), 'allow');
    await user.selectOptions(screen.getByLabelText('If fires were missed'), 'drop');
    await user.click(screen.getByRole('radio', { name: 'Interval' }));
    await user.selectOptions(screen.getByLabelText('Unit'), 'hr');
    await user.clear(screen.getByLabelText('Every'));
    await user.type(screen.getByLabelText('Every'), '2');
    await user.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(calls().createSchedule).toHaveBeenCalled());
    const body = calls().createSchedule!.mock.calls[0]![0].body;
    expect(body.pack).toEqual({ id: 'pack_b', pin: 'latest' });
    expect(body.trigger).toEqual({ type: 'interval', everySeconds: 7200 });
    expect(body.policies).toEqual({ overlap: 'allow', missedFire: 'drop', maxConcurrent: 1 });
  });

  it('takes a webhook by the name of its secret, and previews nothing for it', async () => {
    const user = userEvent.setup();
    renderApp('/schedules/new');
    await fillBasics(user);
    await user.click(screen.getByRole('radio', { name: 'Webhook' }));
    expect(screen.getByText(/A webhook has no fire times/)).toBeTruthy();
    await user.type(screen.getByLabelText('Secret name'), 'github-hook');
    await user.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(calls().createSchedule).toHaveBeenCalled());
    expect(calls().createSchedule!.mock.calls[0]![0].body.trigger).toEqual({
      type: 'webhook',
      url: '',
      secretRef: 'github-hook',
    });
    expect(calls().previewSchedule).not.toHaveBeenCalled();
  });

  it('shows what the server refused next to the field it is about', async () => {
    const user = userEvent.setup();
    calls().createSchedule!.mockRejectedValue(
      problem(422, [{ field: 'trigger.expression', message: 'Not a valid cron expression' }]),
    );
    renderApp('/schedules/new');
    await fillBasics(user);
    await user.type(screen.getByLabelText('Cron expression'), '99 * * * *');
    await user.click(screen.getByRole('button', { name: 'Create schedule' }));
    const message = await screen.findByText('Not a valid cron expression');
    const field = screen.getByLabelText('Cron expression');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toBe(message.id);
    expect(screen.getByText('Could not create the schedule')).toBeTruthy();
    // Typing in the field takes its message away.
    await user.type(field, '1');
    await waitFor(() => expect(screen.queryByText('Not a valid cron expression')).toBeNull());
  });

  it('shows the preview’s validation error under the trigger fields', async () => {
    const user = userEvent.setup();
    calls().previewSchedule!.mockRejectedValue(
      problem(422, [{ field: 'trigger', message: 'The cron expression has 3 fields, not 5' }]),
    );
    renderApp('/schedules/new');
    await user.type(await screen.findByLabelText('Cron expression'), '* * *');
    expect(await screen.findByText('The cron expression has 3 fields, not 5')).toBeTruthy();
  });

  it('offers only the trigger types this server can start', async () => {
    (apiMock.capabilities as ReturnType<typeof vi.fn>).mockResolvedValue(
      capabilities({ schedules: { enabled: true, triggers: ['cron', 'once'] } as never }),
    );
    renderApp('/schedules/new');
    await screen.findByRole('radio', { name: 'Cron' });
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Webhook' })).toBeNull());
    expect(screen.queryByRole('radio', { name: 'Interval' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Once' })).toBeTruthy();
  });
});

describe('the menu', () => {
  it('shows only screens that are built, and keeps the routes of the others', async () => {
    renderApp('/runs');
    await screen.findByRole('link', { name: 'Schedules' });
    for (const name of ['Memory', 'Fleet', 'Governance'])
      expect(screen.queryByRole('link', { name })).toBeNull();
    for (const name of ['Inbox', 'Runs', 'Packs', 'Agents', 'Studio'])
      expect(screen.getByRole('link', { name: new RegExp(name) })).toBeTruthy();
  });

  it('still opens an unbuilt screen by its address', async () => {
    renderApp('/fleet');
    expect(await screen.findByText('Not built in this preview yet')).toBeTruthy();
  });
});

describe('a sleeping run', () => {
  it('says when it wakes, and why', async () => {
    (apiMock.runs as Spies).get!.mockResolvedValue(
      run({
        status: 'waiting',
        wake: { at: inFuture(90), note: 'Waiting for the nightly build', count: 1 },
      }),
    );
    renderApp('/runs/run_1');
    expect(await screen.findByText(/This run is sleeping and wakes in/)).toBeTruthy();
    expect(screen.getByText(/Waiting for the nightly build\./)).toBeTruthy();
  });
});

describe('Schedules that run on your own computer', () => {
  const laptop = {
    id: 'rnr_laptop',
    orgId: 'org_local',
    name: 'Priya’s MacBook',
    kind: 'client',
    status: 'active',
    attachedVia: 'browser',
    ownerId: 'u_priya',
    connected: true,
    acceptsUnattended: true,
    keepAwake: { mode: 'while-running', onlyOnMains: false, state: 'idle', method: 'caffeinate' },
    createdAt: '2026-12-01T09:00:00.000Z',
  };

  it('offers your computers under "Run on", explains it plainly, and sends the target and the offline policy (administrators also get details)', async () => {
    const user = userEvent.setup();
    calls().listRunners!.mockResolvedValue(page([laptop]));
    renderApp('/schedules/new');
    await user.type(await screen.findByLabelText('Name'), 'Nightly');
    await user.type(screen.getByLabelText('What should the team do?'), 'Check');
    await user.type(screen.getByLabelText('Cron expression'), '0 2 * * *');
    await user.selectOptions(await screen.findByLabelText('Run on'), 'rnr_laptop');
    expect(
      screen.getByText(
        'Your machine must be on and connected; it may sleep only if you allow keep-awake.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Takes scheduled runs.')).toBeTruthy();
    // Wait is the default, for four hours; the exact policy is for administrators only.
    expect(
      (screen.getByLabelText('If that computer is off or offline') as HTMLSelectElement).value,
    ).toBe('wait');
    expect((screen.getByLabelText('Wait up to (hours)') as HTMLInputElement).value).toBe('4');
    // The signed-in test user is an administrator, so the exact policy is there, folded away.
    expect(screen.getByText('Details for administrators')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(calls().createSchedule).toHaveBeenCalled());
    const body = calls().createSchedule!.mock.calls[0]![0].body;
    expect(body.target).toEqual({ type: 'runner', runnerId: 'rnr_laptop' });
    expect(body.offline).toEqual({ policy: 'wait', waitMinutes: 240 });
  });

  it('says a fire is held, and why, on the schedule', async () => {
    calls().getSchedule!.mockResolvedValue(
      schedule({
        target: { type: 'runner', runnerId: 'rnr_laptop' },
        waiting: {
          fireAt: '2026-12-17T02:00:00.000Z',
          since: '2026-12-17T02:00:00.000Z',
          until: '2026-12-17T06:00:00.000Z',
          reason: 'offline',
          message: 'The computer this schedule runs on is not online. The run is waiting for it.',
        },
      }),
    );
    renderApp('/schedules/sch_1');
    expect(
      await screen.findByText(/is not online\. The run is waiting for it\. It is skipped if/),
    ).toBeTruthy();
    expect(screen.getByText('Your computer')).toBeTruthy();
  });
});

describe('Edit schedule', () => {
  const stale = () =>
    new ApiError('The If-Match value does not match the current version', 412, {
      type: 'x',
      title: 'Precondition failed',
      status: 412,
      code: 'precondition_failed',
    });

  it('opens from the schedule, filled with its values, and offers no way to change the project or computer', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/schedules/sch_1');
    await user.click(await screen.findByRole('link', { name: 'Edit: Nightly check' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/schedules/sch_1/edit'));
    expect(await screen.findByRole('heading', { name: 'Edit schedule' })).toBeTruthy();
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Nightly check');
    expect(screen.getByLabelText('What should the team do?')).toHaveProperty(
      'value',
      'Check the dependencies',
    );
    expect(screen.getByLabelText('Cron expression')).toHaveProperty('value', '0 9 * * 1-5');
    expect(screen.getByLabelText('Time zone')).toHaveProperty('value', 'Europe/London');
    expect(screen.getByLabelText('Budget per run (USD)')).toHaveProperty('value', '5');
    await user.click(screen.getByRole('button', { name: /More options/ }));
    expect(screen.queryByLabelText('Project')).toBeNull();
    expect(screen.queryByLabelText('Run on')).toBeNull();
    // Nothing is changed yet, so there is nothing to save.
    expect(screen.getByRole('button', { name: 'Save changes' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Change something to save.')).toBeTruthy();
  });

  it('sends only what changed, with the version it was opened on, and returns to the schedule', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/schedules/sch_1/edit');
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Weekday check');
    const zone = screen.getByLabelText('Time zone');
    await user.clear(zone);
    await user.type(zone, 'Asia/Kolkata');
    const budget = screen.getByLabelText('Budget per run (USD)');
    await user.clear(budget);
    await user.type(budget, '12');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls().patchSchedule).toHaveBeenCalledTimes(1));
    expect(calls().patchSchedule).toHaveBeenCalledWith({
      params: { id: 'sch_1' },
      ifMatch: 'v7',
      body: {
        name: 'Weekday check',
        trigger: { type: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Kolkata' },
        budget: { perRun: { amount: 12, currency: 'USD' } },
      },
    });
    expect(await screen.findByText('Schedule saved')).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe('/schedules/sch_1'));
  });

  it('keeps what the form has no field for: other input, the period budget and a policy it cannot offer', async () => {
    const user = userEvent.setup();
    calls().getSchedule!.mockResolvedValue(
      schedule({
        input: { text: 'Check', repo: 'acme/api' },
        budget: {
          perRun: { amount: 5, currency: 'USD' },
          perPeriod: { amount: { amount: 50, currency: 'USD' }, period: 'week' },
        },
        trigger: { type: 'interval', everySeconds: 7200 },
      }),
    );
    renderApp('/schedules/sch_1/edit');
    expect(await screen.findByLabelText('Every')).toHaveProperty('value', '2');
    expect(screen.getByLabelText('Unit')).toHaveProperty('value', 'hr');
    await user.type(screen.getByLabelText('What should the team do?'), ' well');
    await user.clear(screen.getByLabelText('Budget per run (USD)'));
    await user.type(screen.getByLabelText('Budget per run (USD)'), '9');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls().patchSchedule).toHaveBeenCalled());
    const { body } = calls().patchSchedule!.mock.calls[0]![0];
    expect(body.input).toEqual({ text: 'Check well', repo: 'acme/api' });
    expect(body.budget).toEqual({
      perRun: { amount: 9, currency: 'USD' },
      perPeriod: { amount: { amount: 50, currency: 'USD' }, period: 'week' },
    });
    expect(body.trigger).toBeUndefined(); // the timer is not reset when the time did not change
  });

  it('says a stale edit was refused, what to do, and loads the latest on request', async () => {
    const user = userEvent.setup();
    calls().patchSchedule!.mockRejectedValueOnce(stale());
    renderApp('/schedules/sch_1/edit');
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Mine');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Someone changed this schedule')).toBeTruthy();
    expect(screen.getByText(/Load the latest to see what changed/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save changes' })).toHaveProperty('disabled', true);

    // Someone else's version is now the current one.
    calls().getSchedule!.mockResolvedValue(schedule({ name: 'Theirs', version: 9 }));
    await user.click(screen.getByRole('button', { name: 'Load the latest' }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Theirs'));
    expect(screen.queryByText('Someone changed this schedule')).toBeNull();

    await user.type(screen.getByLabelText('Name'), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls().patchSchedule).toHaveBeenCalledTimes(2));
    expect(calls().patchSchedule!.mock.calls[1]![0].ifMatch).toBe('v9');
  });
});

describe('Webhook schedules and the pack sandbox', () => {
  const view = (setting: string, sandboxed = true) => ({
    packId: 'pack_a',
    setting,
    canChange: true,
    resolves: [{ where: 'this_server', sandboxed, reason: 'x' }],
  });
  const open = async (v: object) => {
    calls().getPackSandbox!.mockResolvedValue(v);
    const user = userEvent.setup();
    renderApp('/schedules/new');
    await user.click(await screen.findByRole('radio', { name: 'Webhook' }));
    return user;
  };

  it('advises turning the sandbox on, calmly and with a way to the pack, when the pack is not sandboxed', async () => {
    await open(view('off', false));
    const note = await screen.findByText(/A webhook run starts from text sent by another system/);
    expect(note.closest('[role]')?.getAttribute('role')).toBe('status');
    expect(screen.getByRole('link', { name: 'Open the pack' }).getAttribute('href')).toBe(
      '/packs/pack_a',
    );
  });

  it('says nothing when the pack is sandboxed, or for a timer', async () => {
    const user = await open(view('on'));
    await screen.findByLabelText('Secret name');
    await waitFor(() => expect(calls().getPackSandbox).toHaveBeenCalled());
    expect(screen.queryByText(/A webhook run starts from text/)).toBeNull();
    calls().getPackSandbox!.mockResolvedValue(view('off', false));
    await user.click(screen.getByRole('radio', { name: 'Cron' }));
    expect(screen.queryByText(/A webhook run starts from text/)).toBeNull();
  });
});
