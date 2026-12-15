import { describe, expect, it } from 'vitest';
import { InProcessProvisioner, type RunnerConnections } from '../../src/index.js';

describe('InProcessProvisioner', () => {
  it('hands out the one runner of the server and removes nothing', async () => {
    const waited: string[] = [];
    const connections: RunnerConnections = {
      whenConnected: async (id) => void waited.push(id),
    };
    const p = new InProcessProvisioner({
      runnerId: 'rnr_inprocess',
      orgId: 'org_local',
      connections,
      now: () => new Date('2026-12-16T00:00:00Z'),
    });
    const lease = await p.acquire({ orgId: 'org_local', runId: 'run_1' });
    expect(lease).toMatchObject({
      runnerId: 'rnr_inprocess',
      placement: 'inprocess',
      provisioner: 'inprocess',
      runId: 'run_1',
    });
    expect(waited).toEqual(['rnr_inprocess']);
    await p.release();
  });

  it('refuses another organisation', async () => {
    const p = new InProcessProvisioner({ runnerId: 'rnr_inprocess', orgId: 'org_local' });
    await expect(p.acquire({ orgId: 'org_other', runId: 'run_1' })).rejects.toThrow(/serves/);
  });
});
