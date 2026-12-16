import { describe, expect, it } from 'vitest';
import { resolveSandbox, type SandboxPlace } from '../../src/index.js';
import { priya, setup } from './helpers.js';

describe('what a pack’s sandbox setting comes to', () => {
  it.each<[SandboxPlace, boolean]>([
    ['this_server', true],
    ['remote_runner', true],
    ['hosted_shared', true],
    ['hosted_run', false],
  ])('automatic on %s is sandboxed: %s', (place, enabled) => {
    expect(resolveSandbox('auto', place)).toMatchObject({ enabled });
    expect(resolveSandbox('auto', place).reason).toMatch(/^Automatic: /);
  });

  it.each(['this_server', 'remote_runner', 'hosted_shared', 'hosted_run'] as const)(
    'on and off are the same on %s',
    (place) => {
      expect(resolveSandbox('on', place).enabled).toBe(true);
      expect(resolveSandbox('off', place).enabled).toBe(false);
    },
  );
});

describe('a run keeps the sandbox setting it was created with', () => {
  const input = { text: 'notes' };

  it('records the setting of the moment, and a later change is for later runs', async () => {
    const { engine, p: ports } = setup();
    let setting: 'auto' | 'on' | 'off' = 'off';
    ports.packSandbox = async () => setting;
    const first = await engine.runs.create({ packId: 'pack_demo', input }, priya);
    expect(first.sandbox).toEqual({ setting: 'off', agents: {} });
    setting = 'on';
    const second = await engine.runs.create({ packId: 'pack_demo', input }, priya);
    expect(second.sandbox?.setting).toBe('on');
    expect((await ports.store.runs.get(first.id))?.value.run.sandbox?.setting).toBe('off');
  });

  it('records nothing where nobody keeps such a setting', async () => {
    const { engine } = setup();
    const run = await engine.runs.create({ packId: 'pack_demo', input }, priya);
    expect(run.sandbox).toBeUndefined();
  });

  it('notes how each agent was started, once', async () => {
    const { engine, p: ports } = setup();
    ports.packSandbox = async () => 'auto';
    const run = await engine.runs.create({ packId: 'pack_demo', input }, priya);
    const did = { enabled: false, reason: 'A sandbox of its own.' };
    await engine.runs.noteSandbox(run.id, 'worker', did);
    const after = await engine.runs.noteSandbox(run.id, 'lead', { enabled: true, reason: 'Here.' });
    expect(after?.sandbox).toEqual({
      setting: 'auto',
      agents: { worker: did, lead: { enabled: true, reason: 'Here.' } },
    });
    const version = (await ports.store.runs.get(run.id))!.version;
    await engine.runs.noteSandbox(run.id, 'worker', did);
    expect((await ports.store.runs.get(run.id))!.version).toBe(version);
  });
});
