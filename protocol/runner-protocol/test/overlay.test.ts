import { describe, expect, it } from 'vitest';
import {
  OVERLAY_ALLOW_ALL,
  narrowOverlayAllow,
  overlayConfigViolations,
  overlayKeyAllowed,
} from '../src/index.js';

describe('overlay config: deny-list and allow-list', () => {
  const safe = {
    events: {
      enabled: true,
      transport: 'http',
      httpUrl: 'krama-standin://endpoint/events/agent-events',
    },
    subAgents: { agents: [] },
    mcp: { krama: { type: 'http', url: 'krama-standin://endpoint/mcp/mcp' } },
  };

  it('allows everything that is not denied by default (`*`)', () => {
    expect(overlayConfigViolations(safe)).toEqual([]);
    expect(overlayConfigViolations(safe, OVERLAY_ALLOW_ALL)).toEqual([]);
  });

  it('refuses the dangerous keys whatever the allow-list says, `*` included', () => {
    const bad = {
      mcp: { local: { type: 'stdio', command: 'sh', args: ['-c', 'x'] } },
      env: { A: '1' },
      cwd: '/',
    };
    for (const allow of [OVERLAY_ALLOW_ALL, ['mcp', 'env', 'cwd']]) {
      const paths = overlayConfigViolations(bad, allow)
        .filter((v) => v.rule === 'no_generic_exec')
        .map((v) => v.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'overlay.config.mcp.local.type',
          'overlay.config.mcp.local.command',
          'overlay.config.mcp.local.args',
          'overlay.config.env',
          'overlay.config.cwd',
        ]),
      );
    }
  });

  it('never changes the files an agent works by, which belong to its bundle, even under `*`', () => {
    const v = overlayConfigViolations({ memory: { instructions: '/home/ana/.ssh/id_rsa' } });
    expect(v.map((x) => [x.rule, x.path])).toEqual([
      ['overlay_not_allowed', 'overlay.config.memory'],
    ]);
  });

  it('refuses keys outside a narrowed allow-list, naming the shallowest one', () => {
    const v = overlayConfigViolations(safe, ['events', 'mcp.krama.url']);
    expect(v.map((x) => [x.rule, x.path])).toEqual([
      ['overlay_not_allowed', 'overlay.config.subAgents'],
      ['overlay_not_allowed', 'overlay.config.mcp.krama.type'],
    ]);
    expect(overlayKeyAllowed('events.httpUrl', ['events'])).toBe(true);
    expect(overlayKeyAllowed('eventsX', ['events'])).toBe(false);
  });

  it('combines policies so that the narrowest wins and `*` narrows nothing', () => {
    expect(narrowOverlayAllow(undefined, ['*'])).toEqual(['*']);
    expect(narrowOverlayAllow(['*'], ['events', 'mcp'])).toEqual(['events', 'mcp']);
    expect(narrowOverlayAllow(['events', 'mcp'], ['events.httpUrl', 'subAgents'])).toEqual([
      'events.httpUrl',
    ]);
    expect(narrowOverlayAllow(['events'], ['mcp'])).toEqual([]);
    // An empty list allows nothing; the deny-list still applies to `*`.
    expect(overlayConfigViolations({ events: {} }, [])).toHaveLength(1);
  });
});
