import { describe, expect, it } from 'vitest';
import { liveAgentInOrg, type LiveAgent } from '../src/agents/in-use.js';

const agent = (definitionId: string, runId: string, status = 'ready'): LiveAgent => ({
  definitionId,
  status,
  assignment: { runId },
});

describe('liveAgentInOrg', () => {
  const mine = new Set(['run_a']);
  const hasRun = async (id: string) => mine.has(id);

  it("counts an agent of the organisation's own run", async () => {
    expect(await liveAgentInOrg([agent('d', 'run_a')], 'd', hasRun)).toBe(true);
  });

  it("ignores another organisation's agent that uses the same definition id", async () => {
    expect(await liveAgentInOrg([agent('d', 'run_other')], 'd', hasRun)).toBe(false);
  });

  it('ignores stopped agents, other definitions and agents without a run', async () => {
    const agents = [
      agent('d', 'run_a', 'stopped'),
      agent('other', 'run_a'),
      { definitionId: 'd', status: 'ready' },
    ];
    expect(await liveAgentInOrg(agents, 'd', hasRun)).toBe(false);
  });
});
