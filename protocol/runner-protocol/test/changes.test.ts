import { describe, expect, it } from 'vitest';
import * as rp from '../src/index.js';

const H = 'a'.repeat(64);
const turn = {
  turnId: 'trn_abcdefgh',
  startedAt: '2026-12-16T09:00:00Z',
  endedAt: '2026-12-16T09:01:00Z',
  endedBy: 'task_state' as const,
};
const base = {
  runId: 'run_1',
  agentInstanceId: 'agt_1',
  workspaceId: 'shared',
  turn,
  method: 'snapshot' as const,
  files: [],
  limits: { maxFileBytes: 1024 },
  at: '2026-12-16T09:01:00Z',
};

describe('workspace changes', () => {
  it('is an event of the catalogue, behind a feature', () => {
    expect(rp.RUNNER_EVENT_NAMES).toContain('workspace.changes');
    expect(rp.WORKSPACE_CHANGES_FEATURE).toBe('workspace.changes');
    expect(rp.featureName.safeParse(rp.WORKSPACE_CHANGES_FEATURE).success).toBe(true);
  });

  it('refuses a path that leaves the workspace', () => {
    const bad = {
      ...base,
      files: [{ path: '../etc/passwd', change: 'added', size: 1, sha256: H }],
    };
    expect(rp.workspaceChanges.safeParse(bad).success).toBe(false);
    const ok = { ...base, files: [{ path: 'src/a.ts', change: 'added', size: 1, sha256: H }] };
    expect(rp.workspaceChanges.safeParse(ok).success).toBe(true);
  });

  it('refuses a body that is not a sha256', () => {
    const bad = {
      ...base,
      files: [{ path: 'a', change: 'added', body: { sha256: 'nope', size: 1 } }],
    };
    expect(rp.workspaceChanges.safeParse(bad).success).toBe(false);
  });

  it("the changes endpoint is the runner's own: no spawn grants it, a binding is enough", () => {
    expect(rp.logicalEndpoint.safeParse('changes').success).toBe(false);
    expect(rp.isRunnerOnlyEndpoint('changes')).toBe(true);
    const spawned = new Map([['agt_1', { runId: 'run_1', endpoints: [] as rp.LogicalEndpoint[] }]]);
    const open = (agent: string, endpoint: rp.StreamEndpoint) => ({
      target: { kind: 'endpoint' as const, endpoint },
      binding: { runId: 'run_1' as const, agentInstanceId: agent as `agt_${string}` },
    });
    expect(rp.authorizeEndpointStream(open('agt_1', 'changes'), spawned).allowed).toBe(true);
    expect(rp.authorizeEndpointStream(open('agt_1', 'mcp'), spawned).allowed).toBe(false);
    // Not a recorded agent: refused whatever the endpoint.
    expect(rp.authorizeEndpointStream(open('agt_other', 'changes'), spawned).allowed).toBe(false);
  });

  it('a path names the hash of the body', () => {
    expect(rp.CHANGES_OBJECT_PATH.test(rp.changesObjectPath(H))).toBe(true);
    expect(rp.CHANGES_OBJECT_PATH.test('/workspace-changes/objects/short')).toBe(false);
    expect(rp.ENDPOINT_RULES.changes.methods).toEqual(['POST']);
  });
});

describe('the upload notice', () => {
  it('says what is uploaded and what never is, with the limit', () => {
    const n = rp.uploadNotice();
    expect(n.uploaded.map((i) => i.id)).toEqual([
      'transcript',
      'tool-calls',
      'usage',
      'workspace-changes',
    ]);
    expect(n.neverUploaded.map((i) => i.id)).toEqual([
      'secret-values',
      'cli-logins',
      'outside-workspace',
    ]);
    const text = rp.uploadNoticeText(n).join('\n');
    expect(text).toContain('1 MiB');
    expect(rp.uploadNoticeText(rp.uploadNotice({ maxFileBytes: 256 * 1024 })).join('\n')).toContain(
      '256 KiB',
    );
  });
});
