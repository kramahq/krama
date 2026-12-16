import type { Run } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import { hibernationDetails, hibernationNotice, sizeText } from '@/lib/hibernation';
import { run } from './fixtures';

const SINCE = '2026-12-16T09:00:00.000Z';
const hibernation = (
  over: Partial<NonNullable<Run['hibernation']>> = {},
): NonNullable<Run['hibernation']> => ({
  state: 'hibernated',
  since: SINCE,
  waitingSince: '2026-12-16T08:30:00.000Z',
  mode: 'restart',
  agents: [
    { id: 'agt_1', role: 'orchestrator', backend: 'a2a-claude', session: 'resume' },
    { id: 'agt_2', role: 'reviewer', backend: 'a2a-codex', session: 'restart' },
  ],
  snapshot: {
    id: 'snap_1',
    takenAt: SINCE,
    bytes: 3 * 1024 * 1024,
    files: 1200,
    location: '/data/orgs/org_acme/snapshots/run_1',
    encrypted: false,
    parts: [
      {
        id: 'workspace.shared',
        kind: 'workspace',
        bytes: 3 * 1024 * 1024,
        files: 1200,
        sha256: 'ab'.repeat(32),
      },
    ],
  },
  sandbox: { runnerId: 'rnr_h_1', provisioner: 'kubernetes' },
  ...over,
});

describe('a run that was hibernated while it waited', () => {
  it('tells the person it is paused to save resources and resumes by itself when they answer', () => {
    const n = hibernationNotice(run({ status: 'awaiting_decision', hibernation: hibernation() }));
    expect(n?.title).toBe('Paused to save resources while it waits for you');
    expect(n?.detail).toBe('Nothing was lost: it resumes automatically when you answer.');
    // Nothing an end user does not need: no ids, sizes or storage paths.
    expect(JSON.stringify(n)).not.toMatch(/snap_|rnr_|sha256|orgs\//);
  });

  it('says what ends the wait for a sleeping and for a paused run', () => {
    expect(
      hibernationNotice(run({ status: 'waiting', hibernation: hibernation() }))?.detail,
    ).toContain('when it wakes');
    expect(
      hibernationNotice(run({ status: 'paused', hibernation: hibernation() }))?.detail,
    ).toContain('when you resume it');
  });

  it('says it is on its way back while it is restored, and that nothing was lost when that is slow', () => {
    const r = run({ status: 'running', hibernation: hibernation({ state: 'restoring' }) });
    expect(hibernationNotice(r)).toMatchObject({ busy: true, title: 'Getting ready to continue' });
    const slow = run({
      status: 'running',
      hibernation: hibernation({ state: 'restoring', error: 'No sandbox could be made' }),
    });
    expect(hibernationNotice(slow)?.detail).toContain('Nothing was lost');
    expect(hibernationNotice(slow)?.detail).not.toContain('No sandbox');
  });

  it('gives an administrator the size, the place, the time and what each backend does afterwards', () => {
    const rows = Object.fromEntries(
      hibernationDetails(run({ status: 'awaiting_decision', hibernation: hibernation() })),
    );
    expect(rows['Snapshot size']).toBe('3.0 MB compressed, 1,200 files');
    expect(rows['Stored at']).toBe('/data/orgs/org_acme/snapshots/run_1');
    expect(rows['Encrypted at rest']).toContain('No');
    expect(rows['Snapshot']).toContain('snap_1');
    expect(rows['Agent orchestrator']).toContain('continues its session');
    expect(rows['Agent reviewer']).toContain('starts afresh');
    expect(rows['Released sandbox']).toBe('rnr_h_1 (kubernetes)');
  });

  it('says nothing for a run that has its sandbox', () => {
    expect(hibernationNotice(run({}))).toBeUndefined();
    expect(hibernationDetails(run({}))).toEqual([]);
  });

  it('writes sizes a person can read', () => {
    expect(sizeText(512)).toBe('512 bytes');
    expect(sizeText(2048)).toBe('2.0 KB');
    expect(sizeText(5 * 1024 ** 3)).toBe('5.0 GB');
  });
});
