import type { StudioCheckItem, StudioDiff } from '@kramahq/contract';
import { ApiError } from '@kramahq/sdk';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetStudioQueue } from '@/api/studio';
import { ChangeList } from '@/components/studio/change-list';
import { groupChecks } from '@/components/studio/tab-check';
import { WorkRead } from '@/components/studio/work-read';
import { Clamp } from '@/components/ui/clamp';
import { apiMock, resetApi } from './api-mock';
import { renderApp } from './render';

vi.mock('@/api/client', async () => {
  const m = await import('./api-mock');
  return { api: m.apiMock, API_BASE: '/api/v1' };
});

type Change = Record<string, unknown> & { op: string };
const calls = () => apiMock.api as Record<string, ReturnType<typeof vi.fn>>;

const agent = (over: Record<string, unknown>) => ({
  id: 'writer',
  role: 'Writer',
  description: 'Writes the draft',
  kind: 'own',
  lead: false,
  tools: [],
  skills: [],
  secrets: [],
  calls: [],
  calledBy: ['lead'],
  depth: 1,
  instructions: { text: '## Tone\n\nWrite `short` sentences.' },
  ...over,
});

const outlineOf = (steps: string[]) => ({
  lead: 'lead',
  agents: [
    agent({ id: 'lead', role: 'Lead', lead: true, depth: 0, calledBy: [], calls: [] }),
    agent({}),
    agent({ id: 'qa', role: 'qa', description: '', instructions: undefined }),
  ],
  levels: [],
  steps: steps.map((text, index) => ({ index, text, asks: index === 1, agents: [] })),
  stops: [
    { index: 0, text: 'Ask for the `repo` first.', standalone: true, certain: true },
    {
      index: 1,
      text: 'Ask for approval of the plan.',
      standalone: false,
      certain: true,
      section: 'A person approves the plan',
    },
  ],
  inputs: [
    { name: 'audience', label: 'Who is it for?', type: 'text', known: true, required: true },
  ],
});

/** A server that keeps the draft: each change is applied, unless `answer` says otherwise. */
function server(steps = ['Write with `outline.md`', 'Ask for approval', 'Finish']) {
  let outline = outlineOf(steps);
  const doc = () => ({
    outline: structuredClone(outline),
    files: [],
    text: '',
    issues: [],
    sources: {},
  });
  const sent: Change[] = [];
  const held: (() => void)[] = [];
  const s = { sent, hold: false, refuse: undefined as string | undefined, held };
  calls().getStudioDocument = vi.fn().mockImplementation(async () => doc());
  calls().getStudioOptions = vi.fn().mockResolvedValue({
    backends: [{ id: 'a2a-claude', label: 'Claude', models: [], canLead: true, allowed: true }],
    pool: [],
    secrets: [],
    packs: [],
    may: { edit: true, publish: true, allow: true },
  });
  calls().getStudioPack = vi.fn().mockResolvedValue({
    packId: 'demo',
    name: 'demo',
    description: 'Demo pack',
    state: 'changed',
    draft: { saves: 1 },
    updatedAt: new Date().toISOString(),
  });
  calls().getStudioDiff = vi.fn().mockResolvedValue({ entries: [], files: [], same: true });
  calls().changeStudioPack = vi
    .fn()
    .mockImplementation(async ({ body }: { body: { changes: Change[] } }) => {
      sent.push(...structuredClone(body.changes));
      if (s.hold) await new Promise<void>((r) => held.push(r));
      if (s.refuse) throw new ApiError(s.refuse, 422);
      for (const c of body.changes) {
        if (c.op === 'setSteps')
          outline = { ...outline, steps: outlineOf(c.steps as string[]).steps };
        if (c.op === 'setInstructions')
          outline = {
            ...outline,
            agents: outline.agents.map((a) =>
              a.id === c.agent ? { ...a, instructions: { text: c.text as string } } : a,
            ),
          };
        if (c.op === 'describeAgent')
          outline = {
            ...outline,
            agents: outline.agents.map((a) =>
              a.id === c.id
                ? {
                    ...a,
                    ...(c.role ? { role: c.role as string } : {}),
                    ...(c.description !== undefined
                      ? { description: c.description as string }
                      : {}),
                  }
                : a,
            ),
          };
      }
      return { document: doc(), diff: {}, exact: true };
    });
  return s;
}

const stepsSent = (s: { sent: Change[] }) =>
  s.sent.filter((c) => c.op === 'setSteps').map((c) => c.steps);
const wordsSent = (s: { sent: Change[] }) =>
  s.sent.filter((c) => c.op === 'setInstructions').map((c) => [c.agent, c.text]);
const readRow = (text: RegExp) => screen.getByText(text).closest('li')!;

beforeEach(() => {
  resetApi();
  localStorage.clear();
  forgetStudioQueue('demo');
  calls().getGitHome = vi.fn().mockResolvedValue({ repositories: [], canEdit: true });
});

describe('Clamp', () => {
  const tall = (height: number) =>
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(height);
  afterEach(() => vi.restoreAllMocks());

  it('has no button when nothing is cut', () => {
    render(<Clamp>Short</Clamp>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the rest on a press, and says so to a screen reader', async () => {
    tall(200);
    render(<Clamp of="step 2">Long</Clamp>);
    const more = screen.getByRole('button', { name: 'Show more of step 2' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    const box = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(box.textContent).toBe('Long');
    expect(box.style.webkitLineClamp).toBe('2');
    await userEvent.click(more);
    expect(box.style.webkitLineClamp).toBe('');
    const less = screen.getByRole('button', { name: 'Show less of step 2' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    // Pressed from the keyboard too, and the focus stays on it.
    less.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Show more of step 2' }),
    );
  });
});

describe('How it works: the steps', () => {
  const open = async (s = server()) => {
    const app = renderApp('/studio/p/demo?tab=work');
    await screen.findByRole('heading', { name: 'Order of work' });
    return { s, ...app };
  };

  it('are read as text, without the marks of Markdown and without fields', async () => {
    await open();
    expect(screen.getByText('outline.md').tagName).toBe('CODE');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(within(readRow(/Ask for approval$/)).getByText('Asks a person')).toBeTruthy();
  });

  it('become a field one at a time, on a press on the words, and are sent once', async () => {
    const { s } = await open();
    await userEvent.click(screen.getByText('Finish'));
    const field = screen.getByRole('textbox', { name: 'Step 3' });
    expect(document.activeElement).toBe(field);
    await userEvent.type(field, ' well');
    // Straight to another step: the first is saved and closed, the second opens.
    await userEvent.click(screen.getByText(/Ask for approval$/));
    await waitFor(() => expect(screen.getAllByRole('textbox')).toHaveLength(1));
    expect(screen.getByRole('textbox', { name: 'Step 2' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(screen.getByText('Finish well')).toBeTruthy();
    expect(stepsSent(s)).toEqual([['Write with `outline.md`', 'Ask for approval', 'Finish well']]);
  });

  it('open from the menu, and Escape goes back with what was written', async () => {
    const { s } = await open();
    await userEvent.click(screen.getByRole('button', { name: 'More for step 1' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    const field = await screen.findByRole('textbox', { name: 'Step 1' });
    await userEvent.type(field, '!');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More for step 1' }));
    await waitFor(() => expect(stepsSent(s)).toHaveLength(1));
    expect(stepsSent(s)[0]).toEqual(['Write with `outline.md`!', 'Ask for approval', 'Finish']);
  });

  it('are sent once when the page is left in the middle of a word', async () => {
    const { s, router } = await open();
    await userEvent.click(screen.getByText('Finish'));
    await userEvent.type(screen.getByRole('textbox'), ' now');
    await act(() => router.navigate({ to: '/tools' }));
    await waitFor(() => expect(stepsSent(s)).toHaveLength(1));
    expect(stepsSent(s)[0]).toEqual(['Write with `outline.md`', 'Ask for approval', 'Finish now']);
  });

  it('are sent once when the tab is closed or another one is looked at', async () => {
    const { s } = await open();
    await userEvent.click(screen.getByText('Finish'));
    await userEvent.type(screen.getByRole('textbox'), ' now');
    act(() => void window.dispatchEvent(new Event('pagehide')));
    act(() => void window.dispatchEvent(new Event('pagehide')));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(stepsSent(s)).toEqual([['Write with `outline.md`', 'Ask for approval', 'Finish now']]);
  });

  it('move from the menu, keep the focus, and going back at once is sent too', async () => {
    const { s } = await open();
    s.hold = true;
    const pick = async (step: number, item: string) => {
      await userEvent.click(screen.getByRole('button', { name: `More for step ${step}` }));
      await userEvent.click(await screen.findByRole('menuitem', { name: item }));
    };
    await pick(3, 'Move up');
    expect(screen.getByText('Step 3 is now step 2')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More for step 2' })),
    );
    await pick(2, 'Move down');
    s.hold = false;
    act(() => s.held.forEach((r) => r()));
    await waitFor(() => expect(stepsSent(s)).toHaveLength(2));
    expect(stepsSent(s)[1]).toEqual(['Write with `outline.md`', 'Ask for approval', 'Finish']);
    await waitFor(() => expect(readRow(/^Finish$/).textContent).toContain('3'));
  });

  it('keep what the server refused, with why, until it is sent again', async () => {
    const { s } = await open();
    s.refuse = 'A step is too long';
    await userEvent.click(screen.getByText('Finish'));
    await userEvent.type(screen.getByRole('textbox'), ' long');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('This is not saved')).toBeTruthy();
    expect(screen.getByText('Finish long')).toBeTruthy();
    s.refuse = undefined;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('This is not saved')).toBeNull());
    expect(screen.getByText('Finish long')).toBeTruthy();
    expect(stepsSent(s)).toHaveLength(2);
  });

  it('leave no empty step behind', async () => {
    const { s } = await open();
    await userEvent.click(screen.getByRole('button', { name: 'Add a step' }));
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Step 4' }));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('4')).toBeNull();
    expect(stepsSent(s)).toEqual([]);
  });
});

describe('How it works: people and questions', () => {
  it('names a stop by its part of the instructions, or by its first words', () => {
    render(<WorkRead outline={outlineOf(['One']) as never} />);
    expect(screen.getByRole('heading', { name: 'A person approves the plan' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Ask for the repo first.' })).toBeTruthy();
    expect(screen.getByText('Who is it for?')).toBeTruthy();
  });

  it('says what review mode does behind a button', async () => {
    render(<WorkRead outline={outlineOf(['One']) as never} />);
    expect(screen.queryByText(/approves the result/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'About the end of a run' }));
    expect(await screen.findByText(/approves the result when a run is started/)).toBeTruthy();
  });
});

describe('The agent page', () => {
  const open = async (id = 'writer', s = server()) => {
    const app = renderApp(`/studio/p/demo/agent/${id}`);
    await screen.findByRole('heading', { name: 'Instructions' });
    return { s, ...app };
  };
  const edit = () => userEvent.click(screen.getByRole('button', { name: 'Edit the instructions' }));
  const field = () => screen.getByRole('textbox', { name: 'Instructions' });

  it('shows the instructions as a document, and a field after Edit', async () => {
    await open();
    expect(screen.getByRole('heading', { name: 'Tone' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Instructions' })).toBeNull();
    await edit();
    expect(document.activeElement).toBe(field());
  });

  it('starts as the field when nothing is written', async () => {
    await open('qa');
    expect((field() as HTMLTextAreaElement).value).toBe('');
    // Nobody said what it does either: those fields are open too.
    expect(screen.getByRole('textbox', { name: 'What it does' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'QA' })).toBeTruthy();
  });

  it('goes back to reading with the new text at once, and sends it once', async () => {
    const { s } = await open();
    s.hold = true;
    await edit();
    await userEvent.type(field(), ' Be kind.');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    // Not saved yet, and shown already.
    expect(screen.getByText(/Be kind\./)).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Edit the instructions' }),
    );
    await edit();
    expect((field() as HTMLTextAreaElement).value).toContain('Be kind.');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    s.hold = false;
    act(() => s.held.forEach((r) => r()));
    await waitFor(() => expect(screen.getAllByText(/^Saved/).length).toBeGreaterThan(0));
    expect(screen.getByText(/Be kind\./)).toBeTruthy();
    expect(wordsSent(s)).toEqual([['writer', '## Tone\n\nWrite `short` sentences. Be kind.']]);
  });

  it('sends what was typed when the page is left in the middle of a word', async () => {
    const { s, router } = await open();
    await edit();
    await userEvent.type(field(), ' Bye.');
    await act(() => router.navigate({ to: '/tools' }));
    await waitFor(() => expect(wordsSent(s)).toHaveLength(1));
    expect(wordsSent(s)[0]![1]).toContain('Bye.');
  });

  it('never carries a half-typed text over to another agent', async () => {
    const { s, router } = await open();
    await edit();
    await userEvent.type(field(), ' Mine.');
    await act(() =>
      router.navigate({
        to: '/studio/p/$name/agent/$agentId',
        params: { name: 'demo', agentId: 'qa' },
      }),
    );
    await screen.findByRole('heading', { level: 1, name: 'QA' });
    expect((field() as HTMLTextAreaElement).value).toBe('');
    await waitFor(() => expect(wordsSent(s)).toHaveLength(1));
    expect(wordsSent(s)[0]![0]).toBe('writer');
  });

  it('keeps a refused text through reading, leaving and coming back, and can send it again', async () => {
    const { s, router } = await open();
    s.refuse = 'Too long for this pack';
    await edit();
    await userEvent.type(field(), ' Precious.');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('This is not saved')).toBeTruthy();
    expect(screen.getByText(/Precious\./)).toBeTruthy();
    await act(() => router.navigate({ to: '/tools' }));
    await act(() =>
      router.navigate({
        to: '/studio/p/$name/agent/$agentId',
        params: { name: 'demo', agentId: 'writer' },
      }),
    );
    expect(await screen.findByText(/Precious\./)).toBeTruthy();
    expect(wordsSent(s)).toHaveLength(1);
    s.refuse = undefined;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('This is not saved')).toBeNull());
    expect(screen.getByText(/Precious\./)).toBeTruthy();
    expect(wordsSent(s)).toHaveLength(2);
  });

  it('can let a refused text go', async () => {
    const { s } = await open();
    s.refuse = 'No';
    await edit();
    await userEvent.type(field(), ' Precious.');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Go back to what is saved' }));
    expect(screen.queryByText(/Precious\./)).toBeNull();
    expect(screen.getByRole('heading', { name: 'Tone' })).toBeTruthy();
  });

  it('reads its name and what it does in the head, and edits them there', async () => {
    const { s } = await open();
    expect(screen.getByText('Writes the draft')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Edit its name and what it does' }));
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(document.activeElement).toBe(name);
    await userEvent.type(name, ' two');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Writer two' })).toBeTruthy();
    await waitFor(() =>
      expect(s.sent).toEqual([{ op: 'describeAgent', id: 'writer', role: 'Writer two' }]),
    );
  });
});

describe('Say a shared fact once', () => {
  it('shows agents that join together as one row that opens', async () => {
    const entry = (id: string) => ({
      kind: 'agent_added' as const,
      agent: id,
      text: `${id} joins the team`,
      after: 'x',
    });
    const diff = {
      entries: [entry('lead'), { kind: 'inputs', text: 'A question changed' }, entry('qa')],
      files: [],
      same: false,
    } as unknown as StudioDiff;
    render(<ChangeList diff={diff} />);
    const row = screen.getByRole('button', { name: /2 agents join the team/ });
    expect(screen.getByRole('img', { name: 'Lead, QA' })).toBeTruthy();
    expect(screen.queryByText('qa joins the team')).toBeNull();
    await userEvent.click(row);
    expect(screen.getByText('qa joins the team')).toBeTruthy();
    expect(screen.getByText('A question changed')).toBeTruthy();
  });

  it('keeps one agent that joins as its own row', () => {
    const diff = {
      entries: [{ kind: 'agent_added', agent: 'qa', text: 'qa joins the team' }],
      files: [],
      same: false,
    } as unknown as StudioDiff;
    render(<ChangeList diff={diff} />);
    expect(screen.getByText('qa joins the team')).toBeTruthy();
  });

  it('joins the same finding of a check, and never two that differ', () => {
    const item = (over: Partial<StudioCheckItem>) =>
      ({ kind: 'model', subject: 'm', status: 'skipped', message: 'Not listed', ...over }) as never;
    const rows = groupChecks([
      item({ agent: 'a' }),
      item({ agent: 'b' }),
      item({ agent: 'c', status: 'missing' }),
      item({ agent: 'd', fix: 'Do this' }),
    ]);
    expect(rows.map((r) => r.agents)).toEqual([['a', 'b'], ['c'], ['d']]);
  });
});
