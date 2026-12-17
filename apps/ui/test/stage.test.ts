import type { Decision } from '@kramahq/contract';
import type { ActivityItem } from '@kramahq/sdk';
import { describe, expect, it } from 'vitest';
import {
  YOU,
  bubbleText,
  buildStage,
  plain,
  doingNow,
  formatSpan,
  statesAt,
  teamFromPack,
  toolCaption,
  truncate,
  type StageModel,
} from '@/lib/stage';
import { inFuture, run } from './fixtures';
import {
  FINAL_DECISION,
  LEAD,
  WRITER,
  answered,
  awaiting,
  builtin,
  delegate,
  kramaTool,
  lifecycle,
  notePack,
  realItems,
  result,
  row,
  savedFile,
  shell,
  secondsIn,
  workerStarted,
} from './stage-fixtures';

const team = () => teamFromPack(notePack, awaiting());
const build = (over: Partial<Parameters<typeof buildStage>[0]> = {}): StageModel =>
  buildStage({
    run: awaiting(),
    team: team(),
    items: realItems(),
    decisions: [FINAL_DECISION],
    ...over,
  });
const kinds = (m: StageModel) => m.beats.map((b) => b.kind);

describe('the team', () => {
  it('reads the lead and the agents it can call from the pack, with models', () => {
    expect(team()).toMatchObject([
      { id: 'lead', label: 'Lead', lead: true, backend: 'a2a-claude', model: 'claude-sonnet-5-5' },
      { id: 'writer', label: 'Writer', lead: false, model: 'claude-haiku-5-5' },
    ]);
  });

  it('knows nothing from a pack that says nothing, and reads a roster pack as roles', () => {
    expect(teamFromPack(undefined)).toEqual([]);
    const roster = teamFromPack({ roster: [{ role: 'code-reviewer' }] } as never, awaiting());
    expect(roster.map((m) => m.label)).toEqual(['Lead', 'Code Reviewer']);
  });
});

describe('the beats of the real two-agent run', () => {
  const m = build();

  it('tells the story in order, one beat per thing a person would say', () => {
    expect(m.beats.map((b) => [b.kind, b.from, b.to])).toEqual([
      ['work', 'lead', undefined], // looked at the run (the tool search is plumbing)
      ['plan', 'lead', undefined],
      ['ask', 'lead', 'writer'],
      ['work', 'writer', undefined],
      ['work', 'writer', undefined], // wrote note.txt (already written: it does not ask)
      ['ask', 'lead', 'writer'], // answers it (task_reply)
      ['handback', 'writer', 'lead'],
      ['work', 'lead', undefined],
      ['sleep', 'lead', undefined],
      ['wake', 'lead', undefined],
      ['work', 'lead', undefined],
      ['ask', 'lead', 'writer'],
      ['work', 'writer', undefined],
      ['handback', 'writer', 'lead'],
      ['work', 'lead', undefined],
      ['need_you', 'lead', YOU],
    ]);
    expect(new Set(m.beats.map((b) => b.id)).size).toBe(m.beats.length);
  });

  it('turns a delegation into an ask from the lead to the right agent, without inventing the words', () => {
    const ask = m.beats.find((b) => b.kind === 'ask')!;
    expect(ask).toMatchObject({
      from: 'lead',
      to: 'writer',
      caption: 'Lead hands Writer a task (write).',
    });
    expect(ask.caption).not.toMatch(/[“”]/);
  });

  it('says the worker wrote the file it named, in the past: the file is already written', () => {
    const wrote = m.beats.find((b) => b.caption.includes('note.txt') && b.from === 'writer')!;
    expect(wrote).toMatchObject({ kind: 'work', caption: 'Writer wrote note.txt.' });
    expect(wrote.to).toBeUndefined();
    expect(bubbleText(wrote)).toBe('Wrote note.txt');
    expect(m.beats.some((b) => /asks|May I/.test(`${b.caption} ${b.say ?? ''}`))).toBe(false);
  });

  it('hands back what the worker answered, from the lead’s result of the call', () => {
    const [first, second] = m.beats.filter((b) => b.kind === 'handback');
    expect(first!.caption).toBe(
      'Writer hands back: Created note.txt in the shared workspace with the exact text you gave.',
    );
    expect(first!.itemIds).toHaveLength(1);
    expect(second!.caption).toMatch(/^Writer hands back: Tea is a comforting drink/);
  });

  it('does not take the worker pausing for input as a hand-back, even when its result is cut off', () => {
    // The result of the first request is cut off mid-text; the next hand-back is the real one.
    expect(m.beats.filter((b) => b.kind === 'handback')).toHaveLength(2);
  });

  it('says how long it sleeps and why, then wakes with the same reason', () => {
    const sleep = m.beats.find((b) => b.kind === 'sleep')!;
    expect(sleep.caption).toBe(
      'Sleeping for 1 min: check that note.txt exists and record the check phase',
    );
    expect(sleep.until).toBe(secondsIn(76));
    expect(m.beats.find((b) => b.kind === 'wake')!.caption).toMatch(
      /^Lead wakes up: check that note\.txt/,
    );
  });

  it('keeps the lead asleep when its turn ends, until it starts again', () => {
    const sleepIdx = m.beats.findIndex((b) => b.kind === 'sleep');
    expect(statesAt(m, sleepIdx).lead).toBe('sleeping');
    const wakeIdx = m.beats.findIndex((b) => b.kind === 'wake');
    expect(statesAt(m, wakeIdx).lead).toBe('working');
  });

  it('has the person needed at the end, from the decision, and not twice from the feed row', () => {
    expect(m.beats.filter((b) => b.kind === 'need_you')).toHaveLength(1);
    const last = m.beats[m.beats.length - 1]!;
    expect(last).toMatchObject({
      kind: 'need_you',
      to: YOU,
      caption: 'Lead needs you: Final approval',
    });
    expect(statesAt(m, m.beats.length - 1).you).toBe('waiting');
  });

  it('shows a worker working while it works and idle once it has handed back', () => {
    const i = m.beats.findIndex((b) => b.kind === 'ask');
    expect(statesAt(m, i)).toMatchObject({ lead: 'working', writer: 'working' });
    const h = m.beats.findIndex((b) => b.kind === 'handback');
    expect(statesAt(m, h)).toMatchObject({ lead: 'working', writer: 'idle' });
  });

  it('adds a line from the lead to every agent and to you, and none between workers that never spoke', () => {
    expect(m.links).toEqual([
      ['lead', YOU],
      ['lead', 'writer'],
    ]);
  });

  it('says what an agent is doing now, from its latest beat', () => {
    const i = m.beats.findIndex((b) => b.kind === 'ask');
    expect(doingNow(m, i, 'writer')).toBe('Lead hands Writer a task (write).');
    expect(doingNow(m, m.beats.length - 1, YOU)).toBe('Waiting for your answer.');
    expect(doingNow(m, m.beats.length - 1, 'writer')).toBe(
      'Writer is not doing anything right now.',
    );
  });
});

describe('coalescing and noise', () => {
  it('makes consecutive tool calls by one agent one work beat that keeps the latest caption', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        workerStarted(1),
        builtin(2, 'Read', WRITER),
        builtin(3, 'Grep', WRITER),
        builtin(4, 'Write', WRITER),
      ],
    });
    expect(m.beats).toHaveLength(1);
    expect(m.beats[0]).toMatchObject({
      kind: 'work',
      from: 'writer',
      caption: 'Writer is writing a file…',
    });
    expect(m.beats[0]!.itemIds).toHaveLength(4);
  });

  it('starts a new work beat when another agent or another kind of beat comes between', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [kramaTool(1, 'get_run'), builtin(2, 'Read', WRITER), kramaTool(3, 'get_budget')],
    });
    expect(m.beats.map((b) => b.from)).toEqual(['lead', 'writer', 'lead']);
  });

  it('ignores results, thinking, internal status and the tool search', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        lifecycle(0, 'started'),
        builtin(1, 'ToolSearch'),
        result(2, LEAD, 'x', '{"a":1}'),
        {
          id: '9',
          at: secondsIn(3),
          type: 'status',
          runId: 'run_1',
          text: 'trace.lifecycle',
        } as ActivityItem,
        {
          id: '10',
          at: secondsIn(4),
          type: 'thinking',
          runId: 'run_1',
          text: 'hmm',
        } as ActivityItem,
      ],
    });
    expect(m.beats).toEqual([]);
  });

  it('reads tools by name, with the file the agent is on, and a generic line for the rest', () => {
    expect(toolCaption('Lead', 'get_run')).toBe('Lead checked the run status.');
    expect(toolCaption('Writer', 'Write', 'note.txt')).toBe('Writer is writing note.txt…');
    expect(toolCaption('Writer', 'Read')).toBe('Writer is reading a file…');
    expect(toolCaption('Writer', 'send_email')).toBe('Writer used send_email.');
  });

  it('reads a tool whose server is part of its name (mcp__server__tool) and a plain tool name', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        {
          id: '1',
          at: secondsIn(1),
          type: 'tool_call',
          runId: 'run_1',
          agent: LEAD,
          toolName: 'mcp__krama__get_budget',
        } as ActivityItem,
      ],
    });
    expect(m.beats[0]!.caption).toBe('Lead checked the budget.');
  });

  it('never shows raw JSON, even when a message is JSON', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        {
          id: '1',
          at: secondsIn(1),
          type: 'message',
          runId: 'run_1',
          agent: LEAD,
          text: '{"a":1}',
        } as ActivityItem,
        {
          id: '2',
          at: secondsIn(2),
          type: 'message',
          runId: 'run_1',
          agent: LEAD,
          text: 'Hello **there**',
        } as ActivityItem,
      ],
    });
    expect(m.beats.map((b) => b.caption)).toEqual(['Lead says: “Hello there”']);
  });
});

describe('asks with words, and the other way to delegate', () => {
  it('quotes the request when the feed records it, cut to about 140 characters', () => {
    const long = 'Write three warm lines about tea. '.repeat(10);
    const call = delegate(1, 'writer__write', 'c1');
    call.data = {
      raw: JSON.stringify({
        tool: 'writer__write',
        server: 'a2a-subagents',
        itemId: 'c1',
        delegation: true,
        input: { message: long },
      }),
    };
    const m = buildStage({ run: run(), team: team(), items: [call] });
    const cap = m.beats[0]!.caption;
    expect(cap.startsWith('Lead asks Writer: “Write three warm lines about tea.')).toBe(true);
    expect(cap.endsWith('…”')).toBe(true);
    expect(cap.length).toBeLessThan(170);
  });

  it('truncates at the limit with an ellipsis and leaves short text alone', () => {
    expect(truncate('a'.repeat(200), 140)).toHaveLength(140);
    expect(truncate('a'.repeat(200), 140).endsWith('…')).toBe(true);
    expect(truncate('short')).toBe('short');
  });

  it('follows Krama’s own delegate_to_agent to the agent that is heard from next', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [kramaTool(1, 'delegate_to_agent', 'k1'), workerStarted(2)],
    });
    expect(m.beats[0]).toMatchObject({
      kind: 'ask',
      from: 'lead',
      to: 'writer',
      caption: 'Lead hands Writer a task.',
    });
  });

  it('draws a line between two workers that talk to each other', () => {
    const items: ActivityItem[] = [
      {
        id: '1',
        at: secondsIn(1),
        type: 'tool_call',
        runId: 'run_1',
        agent: { id: 'a', role: 'writer', backend: 'a2a-claude' },
        data: {
          raw: JSON.stringify({
            tool: 'editor__review',
            server: 'a2a-subagents',
            delegation: true,
            itemId: 'q',
          }),
        },
      } as ActivityItem,
    ];
    const m = buildStage({ run: run(), team: team(), items });
    expect(m.beats[0]).toMatchObject({ from: 'writer', to: 'editor' });
    expect(m.links).toContainEqual(['writer', 'editor']);
    expect(m.agents.map((a) => a.id)).toContain('editor'); // an agent only named in a call still gets a node
  });
});

describe('decisions', () => {
  it('has you answer: need_you then you_answered with the label of the option', () => {
    const m = build({
      run: awaiting({ status: 'running', pendingDecisions: 0 }),
      decisions: [answered()],
    });
    const [need, ans] = m.beats.slice(-2);
    expect(need).toMatchObject({ kind: 'need_you' });
    expect(ans).toMatchObject({
      kind: 'you_answered',
      from: YOU,
      to: 'lead',
      caption: 'You answered: Approve and complete.',
    });
    expect(statesAt(m, m.beats.length - 1)).toMatchObject({ you: 'idle', lead: 'working' });
  });

  it('keeps you waiting until every open question is answered', () => {
    const b = {
      ...FINAL_DECISION,
      id: 'dec_b' as Decision['id'],
      title: 'Second',
      createdAt: secondsIn(84),
    };
    const done = { ...answered(), id: 'dec_a' as Decision['id'], title: 'First' };
    const m = buildStage({ run: awaiting(), team: team(), items: [], decisions: [done, b] });
    const iAns = m.beats.findIndex((x) => x.kind === 'you_answered');
    expect(statesAt(m, iAns).you).toBe('waiting'); // dec_b is still open
  });

  it('uses the feed row for a question the list does not have', () => {
    const items = [
      {
        id: '5',
        at: secondsIn(1),
        type: 'decision',
        runId: 'run_1',
        text: 'Allow writer to create note.txt?',
      } as ActivityItem,
    ];
    const m = buildStage({ run: awaiting(), team: team(), items, decisions: [] });
    expect(m.beats[0]).toMatchObject({
      kind: 'need_you',
      caption: 'Lead needs you: Allow writer to create note.txt?',
    });
  });

  it('says a question expired rather than that you answered it', () => {
    const d = { ...FINAL_DECISION, status: 'expired' as const, resolvedAt: secondsIn(90) };
    const m = buildStage({ run: run(), team: team(), items: [], decisions: [d] });
    expect(m.beats[1]).toMatchObject({ kind: 'note' });
    expect(m.beats[1]!.caption).toMatch(/expired/);
  });
});

describe('how a run ends', () => {
  it('ends a completed run with Done, the lead in the done state and nobody working', () => {
    const m = build({
      run: run({ status: 'completed', endedAt: secondsIn(120) }),
      decisions: [answered()],
    });
    const last = m.beats[m.beats.length - 1]!;
    expect(last).toMatchObject({ kind: 'done', caption: 'Done.' });
    expect(statesAt(m, m.beats.length - 1)).toMatchObject({
      lead: 'done',
      writer: 'idle',
      you: 'idle',
    });
  });

  it('ends a failed run with its reason, ended like a sentence, and the lead failed', () => {
    const m = build({
      run: run({ status: 'failed', statusReason: 'Render timed out' }),
      decisions: [],
    });
    expect(m.beats[m.beats.length - 1]).toMatchObject({
      kind: 'failed',
      caption: 'Failed: Render timed out.',
    });
    expect(statesAt(m, m.beats.length - 1).lead).toBe('failed');
  });

  it('shows a blocked run as failed in tone, and a stopped one as calm', () => {
    const b = build({
      run: run({ status: 'blocked', statusReason: 'No backend allowed' }),
      decisions: [],
    });
    expect(b.beats[b.beats.length - 1]).toMatchObject({
      kind: 'failed',
      caption: 'Blocked: No backend allowed.',
    });
    const s = build({ run: run({ status: 'stopped' }), decisions: [] });
    expect(s.beats[s.beats.length - 1]).toMatchObject({ kind: 'done', caption: 'Stopped.' });
    expect(Object.values(statesAt(s, s.beats.length - 1))).not.toContain('working');
  });

  it('turns a worker’s error into a failed beat from that worker', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        workerStarted(1),
        {
          id: '2',
          at: secondsIn(2),
          type: 'status',
          runId: 'run_1',
          agent: WRITER,
          text: 'agent error',
          data: { raw: '{"eventType":"agent_error"}' },
        } as ActivityItem,
      ],
    });
    expect(m.beats[m.beats.length - 1]).toMatchObject({ kind: 'failed', from: 'writer' });
    expect(statesAt(m, m.beats.length - 1).writer).toBe('failed');
  });

  it('puts the run asleep, with the wake time from the run, and lets nothing pulse', () => {
    const wake = inFuture(12);
    const m = build({
      run: awaiting({
        status: 'waiting',
        pendingDecisions: 0,
        wake: { at: wake, count: 1 } as never,
      }),
      decisions: [],
    });
    const now = statesAt(m, m.beats.length - 1);
    expect(now.lead).toBe('sleeping');
    expect(Object.values(now)).not.toContain('working');
    expect(m.beats.filter((b) => b.kind === 'sleep').pop()!.until).toBe(wake);
  });

  it('shows a paused or interrupted run as calm', () => {
    const p = build({ run: run({ status: 'paused' }), decisions: [] });
    expect(p.beats[p.beats.length - 1]).toMatchObject({ kind: 'note', caption: 'Paused.' });
    const i = build({
      run: run({ status: 'interrupted', statusReason: 'Server restarted' }),
      decisions: [],
    });
    expect(i.beats[i.beats.length - 1]!.caption).toBe('Interrupted: Server restarted.');
  });
});

describe('ordering, and a team nobody told us about', () => {
  it('orders by time whatever order the items arrive in', () => {
    const items = realItems().reverse();
    expect(kinds(build({ items }))).toEqual(kinds(build()));
  });

  it('gives every beat a time that does not go backwards', () => {
    const m = build({
      run: run({ status: 'completed', endedAt: secondsIn(1) }),
      decisions: [answered()],
    });
    const times = m.beats.map((b) => Date.parse(b.at));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('works out the team from the activity when the pack is unknown, with the lead first', () => {
    const m = buildStage({ run: awaiting(), items: realItems(), decisions: [FINAL_DECISION] });
    expect(m.teamDerived).toBe(true);
    expect(m.agents.map((a) => a.label)).toEqual(['Lead', 'Writer']);
    expect(m.agents[0]).toMatchObject({
      lead: true,
      backend: 'a2a-claude',
      model: 'claude-sonnet-5-5',
    });
    expect(m.agents[1]).toMatchObject({ backend: 'a2a-claude', model: 'claude-haiku-5-5' });
    expect(kinds(m)).toEqual(kinds(build()));
  });

  it('shows a lead pulsing for a run that is starting and has no activity yet', () => {
    const m = buildStage({
      run: run({ status: 'planning', pendingDecisions: 0 }),
      items: [],
      decisions: [],
    });
    expect(m.beats).toEqual([]);
    expect(m.initial.lead).toBe('working');
  });

  it('formats a span of time the way a person says it', () => {
    expect(formatSpan(45_000)).toBe('45 s');
    expect(formatSpan(60_000)).toBe('1 min');
    expect(formatSpan(12 * 60_000)).toBe('12 min');
    expect(formatSpan(3 * 3_600_000)).toBe('3 hr');
  });
});

describe('what the real deck run showed wrong', () => {
  it('keeps underscores inside names and paths, and still drops real emphasis', () => {
    expect(plain('Saved to run_01MA1W9C/shared/my_file.md')).toBe(
      'Saved to run_01MA1W9C/shared/my_file.md',
    );
    expect(plain('This is _really_ done and __very__ good, **bold** and `code`')).toBe(
      'This is really done and very good, bold and code',
    );
    expect(plain('## Heading\n> quoted line')).toBe('Heading quoted line');
    expect(plain('snake_case_name stays')).toBe('snake_case_name stays');
  });

  it('shows one save as one moment, when it happened and with the file’s name, and leaves a read a read', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        builtin(10, 'Read'),
        result(10.1, LEAD, 'toolu_Read10', '1\t# Briefing'),
        kramaTool(20, 'store_artifact', 'toolu_save'),
        savedFile(20.5, 'briefing.md'),
        result(
          20.6,
          LEAD,
          'toolu_save',
          JSON.stringify({ id: 'art_1', name: 'briefing.md', version: 1 }),
        ),
      ],
    });
    expect(m.beats.map((b) => [b.caption, b.at])).toEqual([
      ['Lead is reading a file…', secondsIn(10)],
      ['Lead saved briefing.md.', secondsIn(20.5)],
    ]);
  });

  it('says a save from the tool’s answer when the run has no record of the file', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        kramaTool(20, 'store_artifact', 'toolu_save'),
        result(20.6, LEAD, 'toolu_save', JSON.stringify({ id: 'art_1', name: 'deck.html' })),
      ],
    });
    expect(m.beats.map((b) => b.caption)).toEqual(['Lead saved deck.html.']);
  });

  it('shows a shell command, and what it writes when that can be read safely', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [
        shell(1, 'cat deck/outline.md; ls deck'),
        kramaTool(2, 'get_run'),
        shell(3, "cat > deck/slides.md <<'EOF'\n# Title\nEOF"),
      ],
    });
    expect(m.beats.map((b) => b.caption)).toEqual([
      'Writer is running a command…',
      'Lead checked the run status.',
      'Writer is writing slides.md…',
    ]);
  });

  it('keeps the permission wording only for a real request for permission', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [row('status', 1, WRITER, 'decision', { eventType: 'decision', kind: 'permission' })],
    });
    expect(m.beats[0]).toMatchObject({ caption: 'Writer asks permission to go on.', to: 'lead' });
  });

  it('does not add a moment for preparing a question: the question is the moment', () => {
    const m = buildStage({
      run: run(),
      team: team(),
      items: [kramaTool(1, 'request_decision')],
      decisions: [FINAL_DECISION],
    });
    expect(m.beats.map((b) => b.kind)).toEqual(['need_you']);
  });
});
