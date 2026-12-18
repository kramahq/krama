import { describe, expect, it } from 'vitest';
import {
  canRunAgent,
  rankAgents,
  riskFromTools,
  searchWords,
} from '../../src/domain/agent-catalogue.js';

const agent = (id: string, purpose: string, purposes: string[], description = '') => ({
  id,
  name: id.replace(/-/g, ' '),
  purpose,
  description,
  purposes,
});
const agents = [
  agent('reviewer', 'Reviews a document against what was asked.', ['review', 'contract', 'check']),
  agent('writer', 'Writes a clear draft from notes.', ['write', 'draft', 'report']),
  agent(
    'web-researcher',
    'Finds out about a subject on the web.',
    ['research', 'web', 'search'],
    'It can also be asked to review sources.',
  ),
];

describe('finding an agent in plain words', () => {
  it('keeps the words that say what the work is', () => {
    expect(searchWords('Something that reviews contracts, please')).toEqual(['review', 'contract']);
    expect(searchWords('  ')).toEqual([]);
  });

  it('ranks the agent whose purpose fits first, and says why', () => {
    const found = rankAgents(agents, 'something that reviews contracts');
    expect(found.map((a) => a.id)).toEqual(['reviewer', 'web-researcher']);
    expect(found[0]!.match!.score).toBeGreaterThan(found[1]!.match!.score);
    expect(found[0]!.match!.reasons.join(' ')).toMatch(/"review" is in its name/);
  });

  it('finds a word whatever its ending', () => {
    expect(rankAgents(agents, 'writing reports')[0]!.id).toBe('writer');
    expect(rankAgents(agents, 'researching')[0]!.id).toBe('web-researcher');
  });

  it('answers with nothing when nothing fits, and with everything when nothing was asked', () => {
    expect(rankAgents(agents, 'spreadsheet pivot tables')).toEqual([]);
    expect(rankAgents(agents, undefined)).toHaveLength(3);
    expect(rankAgents(agents, 'an agent for me')).toHaveLength(3);
  });
});

describe('what an agent nobody described can change', () => {
  it('is the most its tools can do, and unknown when that cannot be told', () => {
    expect(riskFromTools([{ risk: 'read' }, { risk: 'send' }]).risk).toBe('send');
    expect(riskFromTools([{ risk: 'read' }]).risk).toBe('read');
    expect(riskFromTools([{ risk: 'read' }, {}]).risk).toBe('unknown');
    expect(riskFromTools([]).risk).toBe('unknown');
  });
});

describe('whether an agent can run in a place', () => {
  const claude = { id: 'a2a-claude', label: 'Claude' };
  const server = { kind: 'server' as const, label: 'This server' };
  const tool = (verdict: 'yes' | 'no' | 'unknown', reason: string) => ({
    label: 'Web search',
    place: { ...server, verdict, reasons: [reason] },
  });

  it('says yes when the instance has its backend and every tool can run', () => {
    expect(
      canRunAgent(server, {
        backends: [claude],
        usable: ['a2a-claude'],
        perTool: [tool('yes', 'Nothing is missing.')],
        unknownTools: [],
      }),
    ).toMatchObject({ verdict: 'yes', reasons: ['Runs on Claude.'] });
  });

  it('says no, with what is missing, when a tool cannot run or no backend is switched on', () => {
    const missing = canRunAgent(server, {
      backends: [claude],
      usable: ['a2a-claude'],
      perTool: [tool('no', 'It needs npx.')],
      unknownTools: [],
    });
    expect(missing).toMatchObject({ verdict: 'no', reasons: ['Web search: It needs npx.'] });
    expect(
      canRunAgent(server, { backends: [claude], usable: [], perTool: [], unknownTools: [] }),
    ).toMatchObject({ verdict: 'no' });
  });

  it('says it cannot tell for a machine, and for a tool it does not know', () => {
    const runner = canRunAgent(
      { kind: 'runner', label: 'Laptop', id: 'rnr_1' },
      { backends: [claude], usable: ['a2a-claude'], perTool: [], unknownTools: [] },
    );
    expect(runner).toMatchObject({ verdict: 'unknown', id: 'rnr_1' });
    expect(
      canRunAgent(server, {
        backends: [claude],
        usable: ['a2a-claude'],
        perTool: [],
        unknownTools: ['mystery'],
      }).verdict,
    ).toBe('unknown');
  });
});
