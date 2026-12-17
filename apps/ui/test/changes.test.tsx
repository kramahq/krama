import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiMock, resetApi } from './api-mock';
import { me } from './fixtures';
import { renderApp } from './render';
import {
  diffLines,
  changeTitle,
  groupByStep,
  mergedFiles,
  turnSpan,
  omittedText,
  splitPatch,
  summariseFiles,
} from '@/lib/changes';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Spies = Record<string, ReturnType<typeof vi.fn>>;
const calls = () => apiMock.api as Spies;
const page = <T,>(items: T[]) => ({ items, total: items.length });
const H = (c: string) => c.repeat(64);

const PATCH = [
  'diff --git a/README.md b/README.md',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1,2 +1,2 @@',
  ' # Title',
  '-old line',
  '+new line',
  'diff --git a/src/app.ts b/src/app.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/app.ts',
  '@@ -0,0 +1,1 @@',
  '+export const a = 1;',
  '',
].join('\n');

const set = (over: Record<string, unknown> = {}) => ({
  id: 'rec_1',
  seq: 7,
  at: new Date(Date.now() - 60_000).toISOString(),
  runId: 'run_1',
  stepId: 'step_1',
  phaseId: 'run',
  agent: { id: 'agt_1', role: 'developer' },
  runnerId: 'rnr_laptop',
  workspaceId: 'shared',
  turn: {
    turnId: 'trn_abc12345',
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    endedAt: new Date(Date.now() - 60_000).toISOString(),
    state: 'completed',
    endedBy: 'task_state',
  },
  method: 'git',
  files: [
    {
      path: 'README.md',
      change: 'modified',
      size: 20,
      sha256: H('a'),
      previousSha256: H('b'),
      previousSize: 19,
      binary: false,
      body: { sha256: H('a'), size: 20 },
    },
    {
      path: 'src/app.ts',
      change: 'added',
      size: 21,
      sha256: H('c'),
      binary: false,
      body: { sha256: H('c'), size: 21 },
    },
    {
      path: 'assets/big.bin',
      change: 'added',
      size: 5_000_000,
      sha256: H('d'),
      binary: false,
      omitted: 'too_large',
    },
  ],
  omittedFiles: 0,
  patch: { sha256: H('e'), size: PATCH.length, truncated: false },
  limits: { maxFileBytes: 1024 * 1024 },
  ...over,
});

const content: Record<string, string> = { [H('e')]: PATCH, [H('c')]: 'export const a = 1;\n' };
beforeEach(() => {
  resetApi();
  localStorage.clear();
  calls().listSteps!.mockResolvedValue(
    page([{ id: 'step_1', summary: 'Write the readme', agent: { role: 'developer' } }]),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const sha = String(input).split('/').pop()!;
    return content[sha] !== undefined
      ? new Response(content[sha])
      : new Response('not found', { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

const asOperator = () =>
  vi
    .mocked(apiMock.me as ReturnType<typeof vi.fn>)
    .mockResolvedValue({ ...me, roles: ['operator'] });

describe('the Changes tab: a plain list for everyone', () => {
  it('says what changed in a sentence, per step, and shows the diff of a file on request', async () => {
    asOperator();
    calls().listRunChanges!.mockResolvedValue(page([set()]));
    const user = userEvent.setup();
    renderApp('/runs/run_1?tab=changes');
    const group = await screen.findByRole('region', { name: 'Write the readme' });
    expect(
      within(group).getAllByText('3 files changed: README.md, src/app.ts, +1 more').length,
    ).toBeGreaterThan(0);
    expect(calls().listRunChanges).toHaveBeenCalledWith(
      expect.objectContaining({ params: { id: 'run_1' } }),
    );

    await user.click(within(group).getByRole('button', { name: /^Show the files/ }));
    expect(within(group).getByText('Changed')).toBeTruthy();
    expect(within(group).getAllByText('Added')).toHaveLength(2);
    await user.click(within(group).getByRole('button', { name: 'Show changes in README.md' }));
    const diff = await within(group).findByLabelText('Changes in this file');
    expect(diff.textContent).toContain('old line');
    expect(diff.textContent).toContain('new line');
    // The diff of another file is not shown in this one.
    expect(diff.textContent).not.toContain('export const a');
    // A person who is not an administrator sees no hashes, no limits and no turn details.
    expect(screen.queryByText('SHA-256')).toBeNull();
    expect(screen.queryByText('Upload limit')).toBeNull();
    expect(screen.queryByText('Hash only')).toBeNull();
  });

  it('says when nothing has changed yet', async () => {
    calls().listRunChanges!.mockResolvedValue(page([]));
    renderApp('/runs/run_1?tab=changes');
    expect(await screen.findByText('No file changes yet')).toBeTruthy();
  });

  it('says it could not load, and tries again', async () => {
    calls()
      .listRunChanges!.mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(page([set()]));
    const user = userEvent.setup();
    renderApp('/runs/run_1?tab=changes');
    await user.click(await screen.findByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByRole('region', { name: 'Write the readme' })).toBeTruthy();
  });
});

describe('the Changes tab: full detail for an administrator', () => {
  it('shows hashes, sizes, and which files went up as a hash only, and why', async () => {
    calls().listRunChanges!.mockResolvedValue(page([set()]));
    const user = userEvent.setup();
    renderApp('/runs/run_1?tab=changes');
    const group = await screen.findByRole('region', { name: 'Write the readme' });
    await user.click(within(group).getByRole('button', { name: /^Show the files/ }));
    expect(within(group).getByText('Hash only')).toBeTruthy();
    expect(within(group).getAllByText('Content uploaded')).toHaveLength(2);
    expect(within(group).getByText('assets/big.bin')).toBeTruthy();
    expect(within(group).getByText(/Larger than the upload limit \(1 MiB\)/)).toBeTruthy();
    expect(within(group).getByText(H('a'))).toBeTruthy();
    expect(within(group).getByText('Upload limit')).toBeTruthy();
    expect(within(group).getByText('1 MiB per file')).toBeTruthy();
    expect(within(group).getByText('trn_abc12345')).toBeTruthy();
    expect(within(group).getByText(/assets\/big\.bin/, { selector: 'dd' })).toBeTruthy();
    expect(within(group).getByText('rnr_laptop')).toBeTruthy();
  });

  it('shows the new content when a file has no diff, and explains a file that has nothing to show', async () => {
    calls().listRunChanges!.mockResolvedValue(page([set({ patch: undefined })]));
    const user = userEvent.setup();
    renderApp('/runs/run_1?tab=changes');
    const group = await screen.findByRole('region', { name: 'Write the readme' });
    await user.click(within(group).getByRole('button', { name: /^Show the files/ }));
    await user.click(within(group).getByRole('button', { name: 'Show changes in src/app.ts' }));
    const diff = await within(group).findByLabelText('Changes in this file');
    expect(diff.textContent).toContain('export const a = 1;');
    await user.click(within(group).getByRole('button', { name: 'Show changes in assets/big.bin' }));
    await waitFor(() =>
      expect(within(group).getAllByText(/The content was not kept\./).length).toBeGreaterThan(0),
    );
  });

  it('groups turns that could not be tied to a step, and shows several turns of one step', async () => {
    calls().listRunChanges!.mockResolvedValue(
      page([
        set(),
        set({ id: 'rec_2', seq: 9, turn: { ...set().turn, turnId: 'trn_second01' } }),
        set({ id: 'rec_3', seq: 11, stepId: undefined }),
      ]),
    );
    renderApp('/runs/run_1?tab=changes');
    const group = await screen.findByRole('region', { name: 'Write the readme' });
    expect(within(group).getByText('2 turns')).toBeTruthy();
    // A turn with no step is named by what it changed, not "outside any step".
    expect(screen.queryByRole('region', { name: /outside any step/ })).toBeNull();
    const loose = await screen.findByRole('region', {
      name: 'Changed README.md, added app.ts and big.bin',
    });
    expect(within(loose).getByText(/^\d+ \w+, \d\d:\d\d/)).toBeTruthy();
  });
});

describe('helpers', () => {
  it('names changes that belong to no step by what they changed', () => {
    const f = (path: string, change: 'added' | 'modified' | 'deleted' = 'added') => ({
      path,
      change,
    });
    expect(changeTitle([f('deck/briefing.md'), f('deck/outline.md')])).toBe(
      'Added briefing.md and outline.md',
    );
    expect(changeTitle([f('a.md', 'modified')])).toBe('Changed a.md');
    expect(changeTitle([f('a.md', 'modified'), f('b.md'), f('c.md')])).toBe(
      'Changed a.md, added b.md and c.md',
    );
    expect(changeTitle([f('a'), f('b'), f('c')], 2)).toBe('Added 3 files, and 2 more');
    expect(changeTitle([], 0)).toBe('No files changed');
  });

  it('says when a group of turns ran', () => {
    const at = (h: number, m: number) => new Date(2026, 11, 17, h, m).toISOString();
    const turn = (a: string, b: string) => ({ at: b, turn: { startedAt: a, endedAt: b } }) as never;
    expect(turnSpan([turn(at(11, 30), at(11, 32))])).toBe('17 Dec, 11:30 to 11:32');
    expect(turnSpan([turn(at(11, 30), at(11, 30))])).toBe('17 Dec, 11:30');
  });

  it('summarises the files in a plain sentence', () => {
    expect(summariseFiles([])).toBe('No files changed');
    expect(summariseFiles([{ path: 'a' }])).toBe('1 file changed: a');
    expect(summariseFiles([{ path: 'a' }, { path: 'b' }])).toBe('2 files changed: a, b');
    expect(summariseFiles([{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }])).toBe(
      '4 files changed: a, b, +2 more',
    );
    expect(summariseFiles([{ path: 'a' }], 5)).toBe('6 files changed: a, +5 more');
  });

  it('splits a patch by file and classifies its lines', () => {
    const by = splitPatch(PATCH);
    expect([...by.keys()]).toEqual(['README.md', 'src/app.ts']);
    expect(diffLines(by.get('README.md')!).map((l) => l.kind)).toEqual([
      'hunk',
      'context',
      'del',
      'add',
    ]);
    expect(diffLines('Binary files /dev/null and b/x differ\n')[0]!.kind).toBe('meta');
  });

  it('explains each reason a file went up as a hash only', () => {
    for (const r of [
      'too_large',
      'binary',
      'turn_limit',
      'spool_full',
      'policy',
      'unreadable',
    ] as const)
      expect(omittedText({ omitted: r }, 1024 * 1024)).toMatch(/\w/);
    expect(omittedText({}, 1)).toBeUndefined();
  });

  it('groups by step and keeps the last change of a file that changed twice', () => {
    const a = set() as never;
    const b = set({
      id: 'rec_2',
      stepId: 'step_2',
      files: [{ path: 'README.md', change: 'deleted', binary: false }],
    }) as never;
    expect(groupByStep([a, b]).map((g) => g.stepId)).toEqual(['step_1', 'step_2']);
    expect(mergedFiles([a, b]).find((f) => f.path === 'README.md')!.change).toBe('deleted');
  });
});
