import { describe, expect, it } from 'vitest';
import {
  DomainError,
  EXTERNAL_HOST,
  externalHostAllowed,
  externalHostProblem,
  requireExternalHost,
} from '../src/index.js';

describe('the hosts external agents may be at', () => {
  it('allows any host without a list, and only this machine with an empty one', () => {
    expect(externalHostAllowed('https://v.example/card.json', undefined)).toBe(true);
    expect(externalHostAllowed('https://v.example/card.json', [])).toBe(false);
    for (const url of ['http://127.0.0.1:4100/', 'http://localhost:9/x', 'http://[::1]:4100/'])
      expect(externalHostAllowed(url, []), url).toBe(true);
  });

  it.each([
    ['https://v.example/card.json', ['v.example'], true],
    ['https://V.Example./card.json', ['v.EXAMPLE'], true],
    ['https://v.example:8443/', ['v.example'], true],
    ['https://v.example:8443/', ['v.example:8443'], true],
    ['https://v.example/', ['v.example:443'], true],
    ['https://v.example/', ['v.example:8443'], false],
    ['https://a.v.example/', ['v.example'], false],
    ['https://a.v.example/', ['*.v.example'], true],
    ['https://v.example/', ['*.v.example'], false],
    ['https://evilv.example/', ['*.v.example'], false],
    ['https://v.example.evil.test/', ['v.example'], false],
    // What stands before the @ is a user name, not the host.
    ['https://v.example@evil.test/', ['v.example'], false],
    ['https://localhost.evil.test/', [], false],
    ['https://127.0.0.1.evil.test/', [], false],
    ['http://[2001:db8::1]:80/', ['[2001:db8::1]'], true],
    ['http://[2001:db8::1]:81/', ['[2001:db8::1]:80'], false],
    ['not an address', ['v.example'], false],
  ])('%s with %j: %s', (url, hosts, allowed) => {
    expect(externalHostAllowed(url, hosts)).toBe(allowed);
  });

  it('looks at the endpoint a pack names too, and says which host it is', () => {
    const agent = {
      name: 'vendor',
      agentCardUrl: 'https://good.example/card.json',
      endpointUrlOverride: 'https://other.example/a2a',
    };
    expect(externalHostProblem(agent, ['good.example', 'other.example'])).toBeUndefined();
    expect(externalHostProblem(agent, ['good.example'])).toMatch(/vendor is at other\.example/);
    expect(() => requireExternalHost(agent, ['good.example'])).toThrow(DomainError);
  });

  it('knows an entry from an address or a path', () => {
    for (const ok of ['v.example', 'v.example:8443', '*.v.example', '10.0.0.1', '[::1]:80'])
      expect(EXTERNAL_HOST.test(ok), ok).toBe(true);
    for (const bad of ['https://v.example', 'v.example/x', '*', 'a b', '', 'v.*.example'])
      expect(EXTERNAL_HOST.test(bad), bad).toBe(false);
  });
});
