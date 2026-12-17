import type { ActivityItem } from '@kramahq/sdk';
import { describe, expect, it } from 'vitest';
import {
  buildEntries,
  entryShown,
  firstLine,
  readString,
  readableOutput,
  shellAction,
  type Entry,
} from '@/lib/activity';
import {
  LEAD,
  WRITER,
  builtin,
  delegate,
  kramaTool,
  lifecycle,
  realItems,
  result,
  row,
  savedFile,
  shell,
  thinking,
  workerAsksToWrite,
  workerStarted,
} from './stage-fixtures';

const titles = (es: Entry[]) => es.filter((e) => !e.technical).map((e) => e.title);
const only = (es: Entry[], title: string) => {
  const hit = es.filter((e) => e.title === title);
  expect(hit).toHaveLength(1);
  return hit[0]!;
};

describe('reading a payload the server cut off', () => {
  it('reads a string up to where the text stops, unescaped, and says it was cut', () => {
    expect(readString('{"output":"a\\nb \\"c\\" \\u00e9","status":"ok"}', 'output')).toEqual({
      value: 'a\nb "c" é',
      cut: false,
    });
    expect(readString('{"output":"line one\\nline tw', 'output')).toEqual({
      value: 'line one\nline tw',
      cut: true,
    });
    // A key inside an escaped string is not the key.
    expect(readString('{"output":"{\\"text\\":\\"x\\"}"}', 'text')).toBeUndefined();
  });

  it('unwraps an answer from its JSON, lays out other JSON, and drops a reader’s line numbers', () => {
    expect(readableOutput('{"status":"success","text":"I wrote **it**."}', false)).toEqual({
      text: 'I wrote **it**.',
      cut: false,
      answer: true,
    });
    expect(readableOutput('{"status":"success","text":"I wrote the brief', false)).toEqual({
      text: 'I wrote the brief',
      cut: true,
      answer: true,
    });
    expect(readableOutput('{"a":1}', false).text).toBe('{\n  "a": 1\n}');
    expect(readableOutput('1\t# Title\n2\t\n3\tBody', false).text).toBe('# Title\n\nBody');
    expect(readableOutput('3 files\n1\tnot numbered', false).text).toBe('3 files\n1\tnot numbered');
  });

  it('previews the first line with words, without markdown marks', () => {
    expect(firstLine('\n\n## **Core** answer\nmore')).toBe('Core answer');
    expect(firstLine('')).toBeUndefined();
  });

  it('reads what a shell command does only when that is safe', () => {
    expect(shellAction("cat > deck/slides.md <<'EOF'\n# x\nEOF")).toEqual({
      verb: 'write',
      file: 'slides.md',
    });
    expect(shellAction('cat <<EOF > notes.txt\nhi\nEOF')).toEqual({
      verb: 'write',
      file: 'notes.txt',
    });
    expect(shellAction('cat deck/outline.md')).toEqual({ verb: 'read', file: 'outline.md' });
    expect(shellAction('cat deck/outline.md; ls deck')).toEqual({ verb: 'run' });
    expect(shellAction('rm -rf build && npm test')).toEqual({ verb: 'run' });
    expect(shellAction(undefined)).toEqual({ verb: 'run' });
  });
});

describe('one row per action', () => {
  // The run has ended: calls the fixture has no result for are not "still going".
  const es = buildEntries(realItems(), { ended: true });

  it('pairs a call with its result by itemId, in plain words, with the output a click away', () => {
    const read = only(es, 'Read a file');
    expect(read.state).toBe('done');
    expect(read.agent?.role).toBe('writer');
    expect(read.items.map((i) => i.type)).toEqual(['tool_call', 'tool_result']);
    expect(read.details).toEqual([
      { label: 'Output', text: 'Tea is a comforting drink.', cut: false, mono: true },
    ]);
    expect(read.preview).toBe('Tea is a comforting drink.');
    // Nothing reads "got a result from" or "tool call" any more.
    expect(es.some((e) => /result|tool call/i.test(e.title))).toBe(false);
  });

  it('turns a delegation into "Asked <agent> to <skill>", with its answer unwrapped', () => {
    const ask = es.filter((e) => e.title === 'Asked Writer to write');
    expect(ask).toHaveLength(2);
    expect(ask[1]!.preview).toBe('Tea is a comforting drink made by steeping leaves in hot water.');
    expect(ask[1]!.details[0]).toMatchObject({ label: 'Answer', mono: false });
    // The first answer was cut off by the server: it says so.
    expect(ask[0]!.details[0]).toMatchObject({ label: 'Answer', cut: true });
    expect(ask[0]!.durationMs).toBe(2100);
  });

  it('makes a worker’s file write and its result nobody called one row, with the full path inside', () => {
    const wrote = only(es, 'Wrote note.txt');
    expect(wrote.agent?.role).toBe('writer');
    expect(wrote.items.map((i) => i.type)).toEqual(['status', 'tool_result']);
    expect(wrote.details[0]).toEqual({
      label: 'Path',
      text: 'C:\\work\\runs\\run_1\\shared\\note.txt',
      mono: true,
    });
    expect(es.some((e) => e.title === 'Asked to go on' || /decision/i.test(e.title))).toBe(false);
  });

  it('shows thinking from the recorded content, as a preview that opens to the whole text', () => {
    const t = only(es, 'Thinking');
    expect(t.preview).toBe('I will allow it.');
    expect(t.details).toEqual([{ label: 'Reasoning', text: 'I will allow it.' }]);
    const empty = buildEntries([row('thinking', 1, LEAD, undefined, { content: '' })]);
    expect(empty[0]!.technical).toBe(true);
    expect(empty[0]!.details).toEqual([]);
  });

  it('keeps plumbing (the tool search, turns starting and ending) as quiet technical lines', () => {
    const tech = es.filter((e) => e.technical);
    expect(tech.map((e) => e.title)).toEqual(
      expect.arrayContaining(['Loaded its tools', 'Started', 'Finished']),
    );
    const started = es.find((e) => e.kind === 'lifecycle' && e.title === 'Started')!;
    expect(started.meta).toBe('claude-sonnet-5-5');
    expect(titles(es)).not.toContain('trace.lifecycle');
    expect(entryShown(started, new Set(), false)).toBe(false);
    expect(entryShown(started, new Set(), true)).toBe(true);
  });

  it('keeps the kind filters working: a call and its result are both "Tool calls"', () => {
    const read = only(es, 'Read a file');
    expect(entryShown(read, new Set(['tool_call']), false)).toBe(true);
    expect(entryShown(read, new Set(['thinking']), false)).toBe(false);
    expect(entryShown(only(es, 'Thinking'), new Set(['thinking']), false)).toBe(true);
  });

  it('reads the real feed in order, the way a person would tell it', () => {
    expect(titles(es)).toEqual([
      'Checked the run status',
      'Planned the work',
      'Asked Writer to write',
      'Wrote note.txt',
      'Thinking',
      'Answered a teammate',
      'Recorded how a step went',
      'Went to sleep',
      'Checked the run status',
      'Asked Writer to write',
      'Read a file',
      'Recorded how a step went',
      'Asked you a question',
    ]);
  });
});

describe('commands, saves, questions and failures', () => {
  it('shows a shell command in one line and the whole of it inside', () => {
    const es = buildEntries([
      shell(1, 'cat deck/outline.md; ls deck', WRITER, 'sh1'),
      result(1.2, WRITER, 'sh1', '# Outline'),
      shell(2, "cat > deck/slides.md <<'EOF'\n# Water\nEOF", WRITER, 'sh2'),
    ]);
    expect(es[0]).toMatchObject({ title: 'Ran a command', code: 'cat deck/outline.md; ls deck' });
    expect(es[0]!.details.map((d) => d.label)).toEqual(['Command', 'Output']);
    expect(es[1]).toMatchObject({
      title: 'Writing slides.md',
      code: "cat > deck/slides.md <<'EOF'",
      state: 'running',
    });
    expect(es[1]!.details[0]!.text).toBe("cat > deck/slides.md <<'EOF'\n# Water\nEOF");
  });

  it('joins a result that arrives after its call is on screen, and one that arrives first', () => {
    const call = builtin(5, 'Read', WRITER, 'r1');
    const res = result(5.5, WRITER, 'r1', 'text');
    const before = buildEntries([call]);
    expect(before[0]).toMatchObject({ title: 'Reading a file', state: 'running' });
    const after = buildEntries([call, res]);
    expect(after[0]).toMatchObject({ id: before[0]!.id, title: 'Read a file', state: 'done' });
    const early = buildEntries([res, call]);
    expect(early).toHaveLength(1);
    expect(early[0]).toMatchObject({ title: 'Read a file', state: 'done' });
  });

  it('does not show a call as still going once the run has ended', () => {
    const [e] = buildEntries([builtin(5, 'Read', WRITER, 'r1')], { ended: true });
    expect(e).toMatchObject({ title: 'Read a file', state: 'unknown' });
  });

  it('shows a failure plainly, with what went wrong', () => {
    const [e] = buildEntries([
      builtin(5, 'Read', WRITER, 'r1'),
      row('tool_result', 6, WRITER, 'tool result', {
        itemId: 'r1',
        output: 'ENOENT: no such file',
        status: 'failed',
      }),
    ]);
    expect(e).toMatchObject({ state: 'failed', preview: 'ENOENT: no such file' });
    expect(e!.details[0]).toMatchObject({ label: 'Error' });
  });

  it('folds a saved file into the call that saved it, and a question into the call that asked it', () => {
    const es = buildEntries([
      kramaTool(1, 'store_artifact', 's1'),
      savedFile(1.3, 'briefing.md'),
      result(1.4, LEAD, 's1', JSON.stringify({ id: 'art_1', name: 'briefing.md' })),
      kramaTool(2, 'request_decision', 'q1'),
      row('decision', 2.1, undefined, 'Approve the storyline?', undefined),
      result(2.2, LEAD, 'q1', '{"decisionId":"dec_1","status":"pending"}'),
      row('decision', 9, undefined, 'Final approval', undefined),
    ]);
    expect(es.map((e) => [e.title, e.preview])).toEqual([
      ['Saved briefing.md', undefined],
      ['Asked you a question', 'Approve the storyline?'],
      ['Asked you a question', 'Final approval'],
    ]);
    expect(entryShown(es[0]!, new Set(['artifact']), false)).toBe(true);
    expect(entryShown(es[1]!, new Set(['decision']), false)).toBe(true);
  });

  it('names a lifecycle line plainly and never prints the event name', () => {
    const es = buildEntries([lifecycle(0, 'started'), workerStarted(1), lifecycle(9, 'finished')]);
    expect(es.map((e) => [e.title, e.meta])).toEqual([
      ['Started', 'claude-sonnet-5-5'],
      ['Started', 'claude-haiku-5-5'],
      ['Finished', undefined],
    ]);
  });

  it('keeps a row for every kind it does not pair, so nothing recorded is lost', () => {
    const items: ActivityItem[] = [
      row('message', 1, LEAD, 'All done here.', undefined),
      row('status', 2, undefined, 'run started', undefined),
      delegate(3, 'designer__build-deck', 'd1'),
      thinking(4),
      workerAsksToWrite(5),
    ];
    expect(buildEntries(items).map((e) => e.title)).toEqual([
      // A short note is its own row, whole.
      'All done here.',
      'Run started',
      'Asking Designer to build deck',
      'Thinking',
      'Wrote note.txt',
    ]);
  });
});
