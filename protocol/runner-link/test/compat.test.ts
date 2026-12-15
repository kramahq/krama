import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  RUNNER_PROTOCOL_SUPPORTED,
  RUNNER_PROTOCOL_VERSION,
  RUNNER_PROTOCOL_VERSIONS_SPOKEN,
  supportedProtocolRange,
  type ProtocolRange,
} from '@kramahq/runner-protocol';
import { describe, expect, it } from 'vitest';

import { LinkServer, ManualClock, createMemoryPipe } from '../src/index.js';
import { identity } from './harness.js';

/**
 * The compatibility policy (ADR-0035, "Compatibility across versions"; PROTOCOL.md section 10): the control plane
 * speaks the current protocol version and the previous one, and tells a runner outside that window which end to update.
 * The window is set in one place, `RUNNER_PROTOCOL_VERSIONS_SPOKEN` in `@kramahq/runner-protocol`; the future is
 * simulated by giving the control plane the range it would have after a release.
 */

const helloFixture = JSON.parse(
  readFileSync(
    createRequire(import.meta.url).resolve(
      '@kramahq/runner-protocol/fixtures/valid/hello-client.json',
    ),
    'utf8',
  ),
) as { frame: Record<string, unknown> };

/** What a control plane answers to the fixture `hello`, announcing `offered`. */
async function answerTo(offered: ProtocolRange, speaks: ProtocolRange) {
  const clock = new ManualClock();
  const server = new LinkServer({ clock, protocol: speaks });
  const pipe = createMemoryPipe({ clock });
  const got: Record<string, unknown>[] = [];
  let closed = false;
  pipe.a.onMessage((t) => got.push(JSON.parse(t) as Record<string, unknown>));
  pipe.a.onClose(() => (closed = true));
  server.accept(pipe.b, { ...identity, runnerId: 'rnr_01JLAPTOP' });
  pipe.a.send(JSON.stringify({ ...helloFixture.frame, protocol: offered }));
  await clock.flush();
  return { first: got[0]!, closed, server };
}

describe('policy constants', () => {
  it('the window is the current version and the previous one, set in one place', () => {
    expect(RUNNER_PROTOCOL_VERSIONS_SPOKEN).toBe(2);
    expect(RUNNER_PROTOCOL_SUPPORTED).toEqual({
      min: Math.max(1, RUNNER_PROTOCOL_VERSION - 1),
      max: RUNNER_PROTOCOL_VERSION,
    });
    expect(supportedProtocolRange(1)).toEqual({ min: 1, max: 1 });
    expect(supportedProtocolRange(2)).toEqual({ min: 1, max: 2 });
    expect(supportedProtocolRange(5)).toEqual({ min: 4, max: 5 });
  });
});

describe('a control plane of this build', () => {
  it('accepts a runner announcing the current version', async () => {
    const { first } = await answerTo(
      { min: 1, max: RUNNER_PROTOCOL_VERSION },
      RUNNER_PROTOCOL_SUPPORTED,
    );
    expect(first).toMatchObject({ t: 'welcome', protocol: RUNNER_PROTOCOL_VERSION });
  });

  it('refuses a runner that needs a later version, and says which end to update', async () => {
    const offered = { min: RUNNER_PROTOCOL_VERSION + 1, max: RUNNER_PROTOCOL_VERSION + 2 };
    const { first, closed } = await answerTo(offered, RUNNER_PROTOCOL_SUPPORTED);
    expect(first).toMatchObject({
      t: 'reject',
      code: 'version_unsupported',
      supported: RUNNER_PROTOCOL_SUPPORTED,
    });
    expect(String(first.message)).toContain('Update the server');
    expect(closed).toBe(true);
  });
});

describe('a control plane after later releases (simulated by its range)', () => {
  for (const current of [2, 3, 5]) {
    const speaks = supportedProtocolRange(current);

    it(`at version ${current} it accepts a runner that announces only the previous version`, async () => {
      const previous = current - 1;
      const { first, server } = await answerTo({ min: previous, max: previous }, speaks);
      expect(first).toMatchObject({ t: 'welcome', protocol: previous });
      expect(server.session('rnr_01JLAPTOP')).toBeDefined();
    });

    it(`at version ${current} it speaks the highest version a newer runner shares`, async () => {
      const { first } = await answerTo({ min: current - 1, max: current + 3 }, speaks);
      expect(first).toMatchObject({ t: 'welcome', protocol: current });
    });

    // Before version 3 the window still reaches back to version 1, so no runner is older than it.
    it.skipIf(current <= RUNNER_PROTOCOL_VERSIONS_SPOKEN)(
      `at version ${current} it refuses a runner older than the window: update the runner`,
      async () => {
        const old = current - RUNNER_PROTOCOL_VERSIONS_SPOKEN;
        const { first, closed } = await answerTo({ min: old, max: old }, speaks);
        expect(first).toMatchObject({
          t: 'reject',
          code: 'version_unsupported',
          supported: speaks,
        });
        expect(String(first.message)).toContain('Update the runner');
        expect(closed).toBe(true);
      },
    );

    it(`at version ${current} it refuses a runner that only speaks later versions: update the server`, async () => {
      const { first } = await answerTo({ min: current + 1, max: current + 2 }, speaks);
      expect(first).toMatchObject({ t: 'reject', code: 'version_unsupported', supported: speaks });
      expect(String(first.message)).toContain('Update the server');
    });
  }
});
