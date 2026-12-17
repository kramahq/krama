import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@kramahq/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/client', async (importOriginal) => {
  const { apiMock, events } = await import('./api-mock');
  return {
    ...(await importOriginal<object>()),
    api: Object.assign(apiMock, {
      events: {
        stream: (o: unknown) => {
          events.open(o);
          events.last = o as typeof events.last;
          return { close: () => {} };
        },
      },
    }),
  };
});

import { apiMock, resetApi } from './api-mock';
import { decision, run } from './fixtures';
import { renderApp } from './render';
import { Markdown } from '@/components/markdown';
import { pickProduced, previewOf } from '@/lib/run-files';

type Fn = ReturnType<typeof vi.fn>;
const calls = () => apiMock.api as Record<string, Fn>;
const runs = () => apiMock.runs as Record<string, Fn>;
const page = <T,>(items: T[]) => ({ items, total: items.length });

const done = run({ status: 'completed' });
const id = done.id;

beforeEach(() => {
  resetApi();
  localStorage.clear();
  runs().get!.mockResolvedValue(done);
  Object.assign(calls(), {
    listWorkspaces: vi.fn().mockResolvedValue({
      items: [{ id: 'shared', mode: 'shared', path: `runs/${id}/shared`, agents: [] }],
    }),
    getWorkspaceTree: vi.fn().mockImplementation(async ({ query }: { query: { path?: string } }) =>
      query.path === 'deck'
        ? {
            items: [
              { name: 'deck.html', path: 'deck/deck.html', type: 'file', size: 900 },
              { name: 'briefing.md', path: 'deck/briefing.md', type: 'file', size: 300 },
            ],
          }
        : {
            items: [
              { name: '.a2a', path: '.a2a', type: 'dir' },
              { name: 'deck', path: 'deck', type: 'dir' },
            ],
          },
    ),
    getWorkspaceGitStatus: vi.fn().mockResolvedValue({ files: [] }),
    listRunChanges: vi.fn().mockResolvedValue(page([])),
    listRunArtifacts: vi.fn().mockResolvedValue(page([])),
    getRunCost: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(async (url: string) =>
        String(url).includes('briefing')
          ? new Response('# Q3 briefing\n\nTickets rose.')
          : new Response('<h1>Slide one</h1><script>window.pwned = 1</script>'),
      ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('what a run produced', () => {
  it('prefers the files the agents are recorded as changing, pages first', () => {
    const present = [
      { workspace: 'shared', path: 'README.md' },
      { workspace: 'shared', path: 'out/notes.md' },
      { workspace: 'shared', path: 'out/deck.html' },
    ];
    expect(
      pickProduced(present, new Set(['shared:out/notes.md', 'shared:out/deck.html'])).map(
        (f) => f.name,
      ),
    ).toEqual(['deck.html', 'notes.md']);
    expect(pickProduced(present, new Set())).toHaveLength(3);
  });

  it('decides how a file is shown from what it is', () => {
    expect(previewOf('deck.html')).toBe('html');
    expect(previewOf('notes.md')).toBe('markdown');
    expect(previewOf('chart.png')).toBe('image');
    expect(previewOf('logo.svg')).toBe('text');
    expect(previewOf('bundle.zip')).toBe('none');
  });

  it('renders Markdown without interpreting HTML or script links in it', () => {
    const { container } = render(
      <Markdown
        text={
          '# Title\n\n<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) [ok](https://example.com)\n\n| a | b |\n|---|---|\n| 1 | 2 |'
        }
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com',
    ]);
    expect(container.querySelector('table td')?.textContent).toBe('1');
  });

  it('shows a page the agents wrote only inside a sandboxed frame', async () => {
    renderApp(`/runs/${id}?tab=artifacts`);
    const frame = await screen.findByTitle('deck.html');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toBe('/artifact-frame.html');
    expect(frame.getAttribute('srcdoc')).toBeNull();
    expect(screen.queryByText('Slide one')).toBeNull();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  it('opens a Markdown file for reading', async () => {
    renderApp(`/runs/${id}?tab=artifacts&file=${encodeURIComponent('ws:shared:deck/briefing.md')}`);
    expect(await screen.findByRole('heading', { name: 'Q3 briefing' })).toBeTruthy();
  });

  it('falls back to saved artifacts when the workspace cannot be read', async () => {
    calls().listWorkspaces!.mockRejectedValue(new Error('away'));
    calls().listRunArtifacts!.mockResolvedValue(
      page([
        {
          id: 'art_1',
          name: 'outline.md',
          size: 12,
          mediaType: 'text/markdown',
          status: 'draft',
          version: 1,
          sha256: 'abc',
          type: 'document',
          producer: { type: 'orchestrator', id },
          createdAt: '2026-12-16T10:00:00.000Z',
        },
      ]),
    );
    renderApp(`/runs/${id}?tab=artifacts`);
    expect(await screen.findByText(/cannot be listed right now/)).toBeTruthy();
    expect(screen.getAllByText('outline.md').length).toBeGreaterThan(0);
  });

  it('browses the workspace', async () => {
    const user = userEvent.setup();
    renderApp(`/runs/${id}?tab=workspace`);
    await user.click(await screen.findByRole('button', { name: 'deck' }));
    await user.click(await screen.findByRole('button', { name: /briefing\.md/ }));
    expect(await screen.findByRole('heading', { name: 'Q3 briefing' })).toBeTruthy();
  });
});

describe('cost', () => {
  const row = (label: string, amount: number | null) => ({
    key: label,
    label,
    cost: amount === null ? null : { amount, currency: 'USD' },
    usage: [],
  });

  it('shows the total, agents and phases, and says "not reported" where nothing was', async () => {
    calls().getRunCost!.mockResolvedValue({
      total: { amount: 1.53, currency: 'USD' },
      usage: [],
      byPhase: [row('Research', null), row('Build', 1.53)],
      byAgent: [row('orchestrator', 1.53)],
      byBackend: [],
      byTool: [],
    });
    renderApp(`/runs/${id}?tab=cost`);
    expect(await screen.findByText('orchestrator')).toBeTruthy();
    expect(screen.getByText('Research').closest('tr')?.textContent).toContain('not reported');
  });

  it('says spend is not split by phase when no phase has a figure, without a table of blanks or blame', async () => {
    calls().getRunCost!.mockResolvedValue({
      total: { amount: 1.3, currency: 'USD' },
      usage: [],
      byPhase: [row('Research', null), row('Outline', null), row('Build', null)],
      byAgent: [
        { ...row('orchestrator', 1.09), usage: [{ unit: 'tokens', quantity: 9485 }] },
        row('writer', 0.1),
      ],
      byBackend: [],
      byTool: [],
    });
    renderApp(`/runs/${id}?tab=cost`);
    expect(
      await screen.findByText('Spend is not split by phase for this run.', { exact: false }),
    ).toBeTruthy();
    expect(screen.queryByText('Research')).toBeNull();
    expect(screen.queryByText(/provider/)).toBeNull();
    expect(screen.queryByText('not reported')).toBeNull();
    // What an agent used is under its name.
    expect(screen.getByText('orchestrator').closest('th')?.textContent).toContain('9,485 tokens');
  });

  it('says so when spend is over the cap', async () => {
    const over = run({
      status: 'stopped',
      budget: {
        max: { amount: 0.25, currency: 'USD' },
        spent: { amount: 0.55, currency: 'USD' },
        warnAtPct: 80,
        onExceed: 'pause',
      },
    });
    runs().get!.mockResolvedValue(over);
    calls().getRunCost!.mockResolvedValue({
      total: over.budget.spent,
      usage: [],
      byPhase: [],
      byAgent: [],
      byBackend: [],
      byTool: [],
    });
    renderApp(`/runs/${over.id}?tab=cost`);
    expect(await screen.findByText('220% of the $0.25 cap: over the cap.')).toBeTruthy();
    expect(screen.getByText(/220% · over cap/)).toBeTruthy();
  });
});

describe('an approval', () => {
  it('shows the whole question and links the files of the run', async () => {
    const question = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the plan.`).join('\n');
    (apiMock.decisions as Record<string, Fn>).list!.mockResolvedValue(
      page([decision({ runId: id, question })]),
    );
    renderApp(`/inbox?id=${decision().id}`);
    expect(await screen.findByText(/Line 12 of the plan/)).toBeTruthy();
    const link = await screen.findByRole('link', { name: 'deck.html' });
    expect(link.getAttribute('href')).toContain('tab=artifacts');
  });

  it('lists the exact saved versions it asks about when the question names them', async () => {
    const art = (aid: string, name: string, status = 'draft') => ({
      id: aid,
      name,
      size: 10,
      mediaType: 'text/markdown',
      status,
      runId: id,
    });
    calls().listRunArtifacts!.mockResolvedValue(
      page([
        art('art_v1', 'outline.md', 'superseded'),
        art('art_v2', 'outline.md'),
        art('art_d', 'deck.html'),
      ]),
    );
    (apiMock.decisions as Record<string, Fn>).list!.mockResolvedValue(
      page([decision({ runId: id, context: { artifacts: ['art_v1'] } })]),
    );
    renderApp(`/inbox?id=${decision().id}`);
    const section = await screen.findByRole('region', { name: 'Files to approve' });
    const link = await within(section).findByRole('link', { name: 'outline.md' });
    expect(link.getAttribute('href')).toContain('file=art%3Aart_v1');
    // Not the workspace's current files.
    expect(within(section).queryByRole('link', { name: 'deck.html' })).toBeNull();
  });
});

describe('a server without machines', () => {
  it('says so instead of offering to connect one, and asks once', async () => {
    calls().listRunners = vi.fn().mockRejectedValue(
      new ApiError('Runners need a public URL', 501, {
        type: 'about:blank',
        title: 'Not implemented',
        status: 501,
        code: 'not_implemented',
        detail: 'Runners need a public URL',
      } as never),
    );
    renderApp('/runners');
    expect(await screen.findByText('Machines are not available on this server')).toBeTruthy();
    expect(screen.queryByText('Connect a machine')).toBeNull();
    await waitFor(() => expect(calls().listRunners).toHaveBeenCalledTimes(1));
  });
});
