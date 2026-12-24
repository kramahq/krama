import type { Run, RunRunner } from '@kramahq/contract';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  graceText,
  runnerBadge,
  runnerDetails,
  runnerNotice,
  unattendedNote,
} from '@/lib/runner-status';
import { apiMock, resetApi } from './api-mock';
import { run } from './fixtures';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

const SINCE = '2026-12-16T09:00:00.000Z';
const runner = (over: Partial<RunRunner> = {}): RunRunner => ({
  id: 'rnr_laptop',
  kind: 'client',
  state: 'disconnected',
  since: SINCE,
  lastSeen: SINCE,
  graceMs: 15 * 60_000,
  ...over,
});
const withRunner = (r: RunRunner | undefined, over: Partial<Run> = {}): Run =>
  run({ ...(r ? { runner: r } : {}), ...over });

const consent: NonNullable<Run['consent']> = {
  runnerId: 'rnr_laptop',
  machine: 'Ana’s laptop',
  code: '7KQ-2PD',
  name: 'Reviewer',
  kind: 'agent',
  digest: `sha256:${'a'.repeat(64)}`,
  source: { type: 'git', url: 'https://github.com/acme/agents', ref: 'main' },
  asks: {
    backend: 'a2a-claude',
    mcpServers: ['gh: npx gh'],
    tools: [],
    secrets: ['ANTHROPIC_API_KEY'],
  },
  since: SINCE,
};

describe('a run whose agent waits for approval on the machine', () => {
  it('says it plainly to a person, with the command to run', () => {
    const r = run({ status: 'running', consent });
    expect(runnerNotice(r)).toMatchObject({
      title: 'Waiting for your approval on Ana’s laptop',
      detail:
        'Run `krama runner approve 7KQ-2PD` there to let Reviewer start. Nothing runs until you do.',
    });
    expect(runnerBadge(r)).toEqual({ label: 'Waiting for your approval', tone: 'you' });
    expect(JSON.stringify(runnerNotice(r))).not.toContain('sha256');
  });

  it('gives an administrator the digest, source and what it asks for', () => {
    const rows = Object.fromEntries(runnerDetails(run({ consent })));
    expect(rows['Bundle digest']).toBe(consent.digest);
    expect(rows['Source']).toBe('git https://github.com/acme/agents at main');
    expect(rows['MCP servers']).toBe('gh: npx gh');
    expect(rows['Secrets (names)']).toBe('ANTHROPIC_API_KEY');
  });
});

describe('what a run says about its runner', () => {
  it('says nothing while the runner is fine', () => {
    expect(runnerNotice(withRunner(undefined))).toBeUndefined();
    expect(runnerBadge(withRunner(undefined))).toBeUndefined();
  });

  it('is calm while the runner is away, and says what happens next', () => {
    const n = runnerNotice(withRunner(runner()))!;
    expect(n.title).toBe('Your machine is offline');
    expect(n.detail).toBe(
      'This run continues when it reconnects. If that takes more than 15 minutes, the run pauses and waits for you.',
    );
    expect(runnerBadge(withRunner(runner()))).toEqual({
      label: 'Waiting for your machine',
      tone: 'neutral',
    });
  });

  it('names the pause and what to do, whether the runner is still away or back', () => {
    const pause = { at: SINCE, options: ['resume' as const] };
    const gone = runnerNotice(withRunner(runner({ pause }), { status: 'paused' }))!;
    expect(gone.title).toBe('Paused: your machine was away for more than 15 minutes');
    expect(gone.detail).toMatch(/resume the run once your machine is back online/);
    const back = runnerNotice(
      withRunner(runner({ pause, state: 'connected' }), { status: 'paused' }),
    )!;
    expect(back.detail).toMatch(/Your machine is back\. Resume the run/);
  });

  it('does not call another kind of runner a laptop, and writes long waits in hours', () => {
    expect(runnerNotice(withRunner(runner({ kind: 'hosted' })))!.title).toBe(
      'The cloud sandbox is offline',
    );
    expect(runnerNotice(withRunner(runner({ kind: undefined })))!.title).toBe(
      'The runner is offline',
    );
    expect(graceText(2 * 3_600_000)).toBe('2 hours');
    expect(graceText(90 * 60_000)).toBe('1 hour 30 minutes');
    expect(graceText(60_000)).toBe('1 minute');
  });

  it('gives an administrator every field', () => {
    const rows = Object.fromEntries(
      runnerDetails(
        withRunner(
          runner({
            session: 'resumable',
            lease: 'held',
            unattended: true,
            graceMs: 2 * 3_600_000,
            graceEndsAt: '2026-12-16T11:00:00.000Z',
            pause: { at: SINCE, options: ['resume', 'move'] },
          }),
        ),
      ),
    );
    expect(Object.keys(rows)).toEqual([
      'Runner id',
      'Type',
      'State',
      'Last seen',
      'Session',
      'Lease on this run',
      'Grace period',
      'Run pauses at',
      'Paused at',
      'Choices',
    ]);
    expect(rows['Runner id']).toBe('rnr_laptop');
    expect(rows['Grace period']).toMatch(/^2 hours/);
    expect(rows['Choices']).toBe('Resume when the runner is back · Move to another runner');
  });
});

describe('the run page', () => {
  beforeEach(() => {
    resetApi();
    localStorage.clear();
    localStorage.setItem('krama.runView', 'details');
  });
  const runs = () => apiMock.runs as Record<string, ReturnType<typeof vi.fn>>;

  it('shows a calm line while the laptop is offline, with no alarm and the details tucked under Details', async () => {
    runs().get!.mockResolvedValue(withRunner(runner()));
    renderApp('/runs/run_1');
    expect(await screen.findByText('Your machine is offline')).toBeTruthy();
    expect(screen.getByText(/This run continues when it reconnects/)).toBeTruthy();
    expect(screen.getByText('Waiting for your machine')).toBeTruthy();
    const details = screen.getByRole('region', { name: 'Runner details' });
    expect(within(details).getByText('rnr_laptop')).toBeTruthy();
    // The banner leads to the machine.
    const link = screen.getAllByRole('link', { name: 'See this machine' })[0]!;
    expect(link.getAttribute('href')).toContain('runner=rnr_laptop');
  });

  it('offers Resume only once the runner is back', async () => {
    const user = userEvent.setup();
    const pause = { at: SINCE, options: ['resume' as const] };
    runs().get!.mockResolvedValue(withRunner(runner({ pause }), { status: 'paused' }));
    const { unmount } = renderApp('/runs/run_1');
    expect(
      await screen.findByText('Paused: your machine was away for more than 15 minutes'),
    ).toBeTruthy();
    const resume = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    unmount();

    runs().get!.mockResolvedValue(
      withRunner(runner({ pause, state: 'connected' }), { status: 'paused' }),
    );
    renderApp('/runs/run_1');
    expect(await screen.findByText(/Your machine is back/)).toBeTruthy();
    const ready = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
    await user.click(ready);
    expect(runs().resume).toHaveBeenCalledWith('run_1');
  });
});

describe('a run nobody started by hand', () => {
  it('says where it runs and what sleep does, in plain words', () => {
    const n = unattendedNote(
      run({
        status: 'running',
        trigger: { type: 'schedule' },
        target: { type: 'runner', runnerId: 'rnr_laptop' },
      }),
    );
    expect(n?.detail).toMatch(/machine sleeps or loses its network.*pauses.*Inbox/);
    expect(unattendedNote(run({ status: 'running', trigger: { type: 'manual' } }))).toBeUndefined();
    expect(
      unattendedNote(run({ status: 'completed', trigger: { type: 'schedule' } })),
    ).toBeUndefined();
  });

  it('says so when it fell back to the cloud, and shows the target to administrators', () => {
    const r = run({ status: 'running', trigger: { type: 'schedule' }, target: { type: 'hosted' } });
    expect(unattendedNote(r)?.title).toBe('Started in the cloud');
    expect(Object.fromEntries(runnerDetails(r))['Asked to run on']).toBe('a hosted sandbox');
  });
});
