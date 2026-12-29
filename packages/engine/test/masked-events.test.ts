import { ORG_LOCAL } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { maskedEvents, Redactor } from '../src/index.js';
import { InMemoryEventLog } from '../src/testing/index.js';

describe('the event log with secrets masked', () => {
  it('has no secret in what is stored, read or streamed', async () => {
    const redactor = new Redactor();
    redactor.addValue('zq7-value-of-a-key', 'secret:tavily');
    const plain = new InMemoryEventLog();
    const log = maskedEvents({ forOrg: () => plain }, redactor).forOrg(ORG_LOCAL);
    const streamed: unknown[] = [];
    log.subscribe((e) => streamed.push(e));
    const draft = {
      type: 'activity.tool_result',
      subject: { type: 'agent', id: 'agt_1' },
      runId: 'run_1',
      data: { text: 'ok', raw: '{"output":"connected with zq7-value-of-a-key"}' },
    } as const;
    const kept = await log.append(draft as never);
    expect(kept.data).toEqual({
      text: 'ok',
      raw: '{"output":"connected with [REDACTED:secret:tavily]"}',
    });
    expect(kept).toMatchObject({ type: draft.type, runId: 'run_1' });
    expect(JSON.stringify([await plain.read(), streamed])).not.toContain('zq7-value');
    // What was handed in is not changed, and an event with nothing said goes through.
    expect(draft.data.raw).toContain('zq7-value');
    expect(
      (await log.append({ type: 'run.started', subject: draft.subject } as never)).id,
    ).toBeTruthy();
  });
});
