import { activityItem } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { activity } from '../src/seed/runs.js';

const raw = (data: Record<string, unknown> | undefined) =>
  JSON.parse(String(data?.['raw'] ?? '{}')) as { itemId?: string; eventType?: string };

describe('the sample activity', () => {
  it('has the shape the contract gives it', () => {
    for (const item of activity) activityItem.parse(item);
  });

  it('names the call each tool result answers, so the web app does not show it as still working', () => {
    const calls = new Map(
      activity.filter((i) => i.type === 'tool_call').map((i) => [raw(i.data).itemId, i]),
    );
    expect(calls.has(undefined)).toBe(false);
    const results = activity.filter((i) => i.type === 'tool_result');
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      const call = calls.get(raw(r.data).itemId);
      expect(call?.toolName).toBe(r.toolName);
      expect(call?.agent).toEqual(r.agent);
    }
  });

  it('ends the turn of the agents that are done', () => {
    const last = new Map<string, string | undefined>();
    for (const i of activity) last.set(`${i.runId} ${i.agent?.id}`, raw(i.data).eventType);
    const done = [...last].filter(([, e]) => e === 'agent_finished').map(([k]) => k);
    expect(done).toEqual([
      'run_01J9AIDLC agt_analyst-1',
      'run_01J9AIDLC agt_architect-1',
      'run_01J9VID agt_voice-1',
      'run_01J9VID agt_critic-1',
      'run_01J9PART agt_developer-1',
      'run_01J9PART agt_reviewer-1',
    ]);
  });
});
