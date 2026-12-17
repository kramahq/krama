import type { Run } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { buildEntries } from '@/lib/activity';
import { followUpGate, followUpThread, progressNote } from '@/lib/follow-ups';
import { buildStage, teamFromPack } from '@/lib/stage';
import { run } from './fixtures';
import { LEAD, WRITER, kramaTool, notePack, result, row, secondsIn } from './stage-fixtures';

const ME = { type: 'user' as const, id: 'u_priya', name: 'Priya' };
const ask = (text: string, s: number, phaseId: string) => ({
  text,
  by: ME,
  at: secondsIn(s),
  phaseId,
});
const usd = (amount: number) => ({ amount, currency: 'USD' as const });

describe('follow-ups as a conversation', () => {
  const twice = (status: Run['status']) =>
    run({
      status,
      followUps: [ask('Make the title bigger', 100, 'fu1'), ask('Now in blue', 200, 'fu2')],
      phases: [
        {
          id: 'fu1',
          label: 'Follow-up 1',
          agentRoles: [],
          dependsOn: [],
          status: 'completed',
          iteration: 1,
        },
        {
          id: 'fu2',
          label: 'Follow-up 2',
          agentRoles: [],
          dependsOn: [],
          status: 'active',
          iteration: 1,
        },
      ],
    });

  it('keeps them oldest first, and only the newest can still be going', () => {
    expect(followUpThread(twice('running')).map((f) => [f.text, f.state])).toEqual([
      ['Make the title bigger', 'done'],
      ['Now in blue', 'working'],
    ]);
    expect(followUpThread(twice('awaiting_decision')).at(-1)!.state).toBe('waiting');
    expect(followUpThread(twice('completed')).at(-1)!.state).toBe('done');
    expect(followUpThread(twice('failed')).at(-1)!.state).toBe('failed');
    expect(followUpThread(twice('paused')).at(-1)!.state).toBe('paused');
    expect(followUpThread(run())).toEqual([]);
  });

  it('is offered only on a completed run, and explains a spent budget instead of offering to fail', () => {
    expect(followUpGate(run({ status: 'running' }))).toEqual({ show: false });
    expect(followUpGate(run({ status: 'completed' }))).toEqual({
      show: true,
      ok: true,
      left: usd(30),
    });
    const spent = run({ status: 'completed' });
    spent.budget = { ...spent.budget, spent: usd(40) };
    expect(followUpGate(spent)).toMatchObject({ show: true, ok: false, reason: 'budget' });
    const unknown = run({ status: 'completed' });
    unknown.budget = { ...unknown.budget, spent: null };
    expect(followUpGate(unknown)).toEqual({ show: true, ok: true });
  });

  it('is a moment in the Live story, from you to the lead, at the time it was asked', () => {
    const r = run({ status: 'running', followUps: [ask('Make the **title** bigger', 30, 'fu1')] });
    const m = buildStage({
      run: r,
      team: teamFromPack(notePack, r),
      items: [
        row('message', 10, LEAD, 'The writer is drafting.', undefined),
        row('message', 40, LEAD, 'Asking the designer now.', undefined),
      ],
    });
    const asked = m.beats.find((b) => b.kind === 'you_asked')!;
    expect(m.beats.map((b) => b.caption)).toEqual([
      'Lead: The writer is drafting.',
      'You asked: “Make the title bigger”',
      'Lead: Asking the designer now.',
    ]);
    expect(asked).toMatchObject({ from: 'you', at: secondsIn(30) });
    expect(asked.to).toBe(m.agents.find((a) => a.lead)!.id);
  });
});

describe('what is going on', () => {
  const note = (s: number, text: string, agent = LEAD) => row('message', s, agent, text, undefined);

  it('is the lead’s newest note, in plain words, while the run works', () => {
    const items = [
      note(1, 'Planning the work.'),
      note(5, 'The writer is **drafting** the outline.'),
      note(9, 'Done here', WRITER),
    ];
    expect(progressNote(items, run({ status: 'running', pendingDecisions: 0 }))).toMatchObject({
      id: items[1]!.id,
      text: 'The writer is drafting the outline.',
    });
    expect(
      progressNote(
        [note(5, 'Sleeping till noon.')],
        run({ status: 'waiting', pendingDecisions: 0 }),
      ),
    ).toBeDefined();
  });

  it('says nothing when there is no note, when the run has ended, or when a decision is the headline', () => {
    const items = [note(5, 'The writer is drafting.')];
    expect(progressNote([], run({ status: 'running', pendingDecisions: 0 }))).toBeUndefined();
    for (const status of ['completed', 'failed', 'stopped'] as const)
      expect(progressNote(items, run({ status, pendingDecisions: 0 }))).toBeUndefined();
    expect(
      progressNote(items, run({ status: 'awaiting_decision', pendingDecisions: 1 })),
    ).toBeUndefined();
    expect(progressNote(items, run({ status: 'running', pendingDecisions: 1 }))).toBeUndefined();
  });

  it('does not carry a note from before the newest follow-up into the new round of work', () => {
    const r = run({
      status: 'running',
      pendingDecisions: 0,
      followUps: [ask('Bigger title', 20, 'fu1')],
    });
    expect(progressNote([note(5, 'All done.')], r)).toBeUndefined();
    expect(progressNote([note(5, 'All done.'), note(25, 'On it.')], r)!.text).toBe('On it.');
  });

  it('shows the note once: the tell_person call that sent it is a technical step, not a second row or moment', () => {
    const items = [
      kramaTool(4, 'tell_person', 't1'),
      result(4, LEAD, 't1', '{"ok":true}'),
      note(4, 'The writer is drafting.'),
    ];
    const rows = buildEntries(items);
    expect(rows.filter((e) => !e.technical).map((e) => e.title)).toEqual([
      'The writer is drafting.',
    ]);
    expect(rows.find((e) => e.tool === 'tell_person')).toMatchObject({
      technical: true,
      title: 'Sent you a note',
    });
    const r = run({ status: 'running', pendingDecisions: 0 });
    const m = buildStage({ run: r, team: teamFromPack(notePack, r), items });
    expect(m.beats.map((b) => b.caption)).toEqual(['Lead: The writer is drafting.']);
  });
});
