import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Pack } from '@kramahq/contract';
import { describe, expect, it, vi } from 'vitest';
import { TeamMap } from '@/components/team-map';
import { pictureOf, rowsOf, teamOfPack, type TeamMapAgent } from '@/lib/team-map';
import { packs } from './fixtures';

const agent = (
  id: string,
  calls: string[] = [],
  extra: Partial<TeamMapAgent> = {},
): TeamMapAgent => ({
  id,
  name: id,
  calls: calls.map((a) => ({ agent: a, hint: `When ${id} needs ${a}` })),
  runsOn: 'Claude',
  model: 'test-model',
  ...extra,
});
const disc = (name: string | RegExp) => screen.getByRole('button', { name });

describe('who is drawn where', () => {
  it('draws the agents of an agent as a group of its own, to any depth', () => {
    const p = pictureOf([
      agent('lead', ['reviewer', 'qa'], { lead: true }),
      agent('reviewer', ['second-reviewer']),
      agent('second-reviewer', ['typist']),
      agent('typist'),
      agent('qa'),
    ]);
    expect(p.lead).toBe('lead');
    expect(p.groups).toEqual([
      { caller: 'lead', members: ['reviewer', 'qa'] },
      { caller: 'reviewer', members: ['second-reviewer'] },
      { caller: 'second-reviewer', members: ['typist'] },
    ]);
    expect(p.loose).toEqual([]);
  });

  it('draws an agent several call once, and keeps all of its callers', () => {
    const p = pictureOf([
      agent('lead', ['writer', 'editor'], { lead: true }),
      agent('writer', ['checker']),
      agent('editor', ['checker']),
      agent('checker'),
    ]);
    expect(p.groups.flatMap((g) => g.members)).toEqual(['writer', 'editor', 'checker']);
    expect(p.nodes.get('checker')!.callers.map((c) => c.id)).toEqual(['writer', 'editor']);
  });

  it('says a loop and an unknown agent instead of failing on them', () => {
    const p = pictureOf([
      agent('lead', ['writer', 'ghost'], { lead: true }),
      agent('writer', ['lead']),
      agent('island', ['atoll']),
      agent('atoll', ['island']),
    ]);
    expect(p.nodes.get('writer')!.wrong).toBe('It ends up calling itself');
    expect(p.nodes.get('ghost')!.wrong).toMatch(/not in the team/);
    // Everybody is drawn once, a loop nobody outside it calls too.
    expect([p.lead, ...p.groups.flatMap((g) => g.members), ...p.loose].sort()).toEqual(
      ['atoll', 'ghost', 'island', 'lead', 'writer'].sort(),
    );
  });

  it('tells two agents with the same role apart by their ids', () => {
    const p = pictureOf([
      agent('lead', ['product-lead', 'design-lead'], { lead: true }),
      agent('product-lead', [], { name: 'Reviewer' }),
      agent('design-lead', [], { name: 'Reviewer' }),
    ]);
    expect([...p.nodes.values()].map((n) => n.label)).toEqual([
      'Lead',
      'Product lead',
      'Design lead',
    ]);
  });

  it('splits a group into even rows', () => {
    const of = (n: number, per: number) =>
      rowsOf(
        Array.from({ length: n }, (_, i) => i),
        per,
      ).map((r) => r.length);
    expect(of(14, 6)).toEqual([5, 5, 4]);
    expect(of(4, 7)).toEqual([4]);
    expect(of(4, 3)).toEqual([2, 2]);
    expect(of(0, 7)).toEqual([]);
  });
});

describe('TeamMap', () => {
  it('shows what an agent does only when it is chosen, and says the shared setup once', async () => {
    const user = userEvent.setup();
    render(
      <TeamMap
        agents={[
          agent('lead', ['security-architect', 'qa'], { lead: true }),
          agent('security-architect', [], { description: 'Finds the cause.', tools: 2 }),
          agent('qa', [], { description: 'Runs the tests.' }),
        ]}
      />,
    );
    expect(screen.getByText(/All run on Claude/).textContent).toContain('test-model');
    expect(screen.queryByText('Finds the cause.')).toBeNull();

    await user.click(disc('Security architect'));
    expect(disc('Security architect').getAttribute('aria-pressed')).toBe('true');
    const detail = within(screen.getByRole('region', { name: 'Security architect' }));
    detail.getByText('security-architect');
    detail.getByText('Finds the cause.');
    detail.getByText('When lead needs security-architect');

    await user.click(disc('QA'));
    expect(screen.queryByText('Finds the cause.')).toBeNull();
    screen.getByText('Runs the tests.');

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(disc('QA'));
  });

  it('puts the backend under each name when they differ', () => {
    render(
      <TeamMap
        agents={[
          agent('lead', ['coder', 'vendor'], { lead: true }),
          agent('coder', [], { runsOn: 'OpenAI Codex' }),
          agent('vendor', [], { runsOn: undefined, model: undefined, external: true }),
        ]}
      />,
    );
    expect(screen.queryByText(/All run on/)).toBeNull();
    disc('Lead, lead, Claude');
    disc('Coder, OpenAI Codex');
    disc('Vendor, external');
  });

  it('draws fifteen agents, each as one button', () => {
    const others = Array.from({ length: 14 }, (_, i) => `agent-${i + 1}`);
    render(
      <TeamMap agents={[agent('lead', others, { lead: true }), ...others.map((o) => agent(o))]} />,
    );
    expect(screen.getAllByRole('button')).toHaveLength(15);
    expect(screen.getAllByRole('list')).toHaveLength(3);
  });

  it('names every caller of a shared agent, each with its own hint', async () => {
    render(
      <TeamMap
        agents={[
          agent('lead', ['writer', 'editor'], { lead: true }),
          agent('writer', ['checker']),
          agent('editor', ['checker']),
          agent('checker'),
        ]}
      />,
    );
    screen.getByText('Writer calls');
    await userEvent.click(disc('Checker'));
    screen.getByText('Called by Writer when');
    screen.getByText('When editor needs checker');
  });

  it('is reached with Tab and moved through with the arrow keys', async () => {
    const user = userEvent.setup();
    render(
      <TeamMap
        agents={[agent('lead', ['writer', 'qa'], { lead: true }), agent('writer'), agent('qa')]}
      />,
    );
    await user.tab();
    expect(document.activeElement).toBe(disc('Lead, lead'));
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(disc('QA'));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(disc('Lead, lead'));
    await user.keyboard('{End}{ArrowLeft}{Enter}');
    screen.getByRole('region', { name: 'Writer' });
  });

  it('shows the roles of a pack that has only a roster, with nobody leading', () => {
    const roster = {
      ...packs[0]!,
      agents: undefined,
      orchestrator: undefined,
      roster: [
        { role: 'writer', select: {} },
        { role: 'reviewer', select: {}, optional: true },
      ],
    } as unknown as Pack;
    render(<TeamMap agents={teamOfPack(roster, [], [])} />);
    disc('Writer');
    disc('Reviewer, optional');
    expect(screen.queryByText(/Not called by anyone/)).toBeNull();
  });

  it('flags what needs fixing, and offers the actions and one more agent', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    render(
      <TeamMap
        agents={[
          agent('lead', ['writer'], { lead: true }),
          agent('writer', [], { problem: true }),
          agent('spare'),
        ]}
        onAdd={onAdd}
        actions={(a) => <button type="button">Edit {a.id}</button>}
      />,
    );
    screen.getByText('Not called by anyone, so it never starts');
    await user.click(disc('Writer, Needs fixing'));
    disc('Edit writer');
    await user.click(disc('Add agent for Lead to call'));
    expect(onAdd).toHaveBeenCalledWith('lead');
  });
});
