import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  exchangeApplies,
  runExchange,
  type KitExchange,
  type KitRole,
} from '../src/conformance.js';

const kitDir = join(
  dirname(createRequire(import.meta.url).resolve('@kramahq/runner-protocol/package.json')),
  'conformance',
  'v1',
);
const kit: KitExchange[] = readdirSync(kitDir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(kitDir, f), 'utf8')) as KitExchange);

describe('conformance kit v1 against @kramahq/runner-link', () => {
  for (const role of ['runner', 'server'] as KitRole[]) {
    describe(`the ${role === 'runner' ? 'runner' : 'control-plane'} side`, () => {
      for (const ex of kit.filter((e) => exchangeApplies(e, role))) {
        it(`${ex.id}: ${ex.title}`, async () => {
          await runExchange(ex, role);
        });
      }
    });
  }

  it('every exchange is played against at least one end, except the transcripts', () => {
    const unplayed = kit.filter((e) => e.subjects.length === 0).map((e) => e.id);
    expect(unplayed).toEqual(['connect-and-spawn']);
  });
});

describe('the harness notices a subject that differs from the script', () => {
  const find = (id: string): KitExchange => structuredClone(kit.find((e) => e.id === id)!);

  it('a welcome that says another version', async () => {
    const ex = find('handshake-new-session');
    ex.steps[1]!.frame!.protocol = 2;
    await expect(runExchange(ex, 'server')).rejects.toThrow(/step 1.*protocol/);
  });

  it('a runner that offers something else than the script says', async () => {
    const ex = find('handshake-new-session');
    (ex.steps[0]!.frame!.runner as { version: string }).version = '9.9.9';
    ex.steps[0]!.with = { capabilities: '$any', 'runner.version': '0.4.0' };
    await expect(runExchange(ex, 'runner')).rejects.toThrow(/runner\.version/);
  });

  it('a close code that is not the one the script names', async () => {
    const ex = find('invalid-seq-gap--server');
    for (const s of ex.steps) if (s.frame?.t === 'close') s.frame.code = 'protocol_error';
    await expect(runExchange(ex, 'server')).rejects.toThrow(/seq_gap/);
  });

  it('a rescue poll that does not say what the script says', async () => {
    const ex = find('rescue-poll-when-blocked--runner');
    ex.steps[1]!.rescue = { reason: 'ws_refused', attempts: 2 };
    await expect(runExchange(ex, 'runner')).rejects.toThrow(/step 1.*attempts/);
  });

  it('a control plane that answers a rescue poll before its hold ends', async () => {
    const ex = find('rescue-desk--server');
    ex.config!.server!.rescueHoldMs = 1000;
    await expect(runExchange(ex, 'server')).rejects.toThrow(/answered the rescue poll/);
  });

  it('a runner that connects while told to wait', async () => {
    const ex = find('rescue-wait-then-stop--runner');
    for (const s of ex.steps)
      if (s.rescue && (s.rescue.directive as { do?: string } | undefined)?.do === 'wait')
        s.rescue = { directive: { do: 'retry', afterMs: 0 } };
    await expect(runExchange(ex, 'runner')).rejects.toThrow(/connected again|polled/);
  });

  it('a frame the subject should not have sent', async () => {
    const ex = find('flow-sender-waits-for-credit--server');
    // Without the credit the sender must stay quiet: grant it nothing and expect the rest anyway.
    ex.steps = ex.steps.filter((s) => s.frame?.t !== 'credit');
    await expect(runExchange(ex, 'server')).rejects.toThrow(
      /no http\.data frame arrived|unexpected/,
    );
  });
});
