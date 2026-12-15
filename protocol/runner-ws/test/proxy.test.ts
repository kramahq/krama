import { describe, expect, it } from 'vitest';
import { parseProxyUrl, proxyFor, stripCredentials } from '../src/index.js';

const u = (s: string) => new URL(s);

describe('proxyFor', () => {
  it('uses HTTPS_PROXY for wss and HTTP_PROXY for ws, lower case first', () => {
    const env = { HTTPS_PROXY: 'http://a:1', http_proxy: 'http://b:2', HTTP_PROXY: 'http://c:3' };
    expect(proxyFor(u('wss://x.test/p'), env)?.host).toBe('a:1');
    expect(proxyFor(u('ws://x.test/p'), env)?.host).toBe('b:2');
  });

  it('falls back to ALL_PROXY and answers none when nothing is set', () => {
    expect(proxyFor(u('wss://x.test'), { ALL_PROXY: 'proxy.corp:3128' })?.href).toBe(
      'http://proxy.corp:3128/',
    );
    expect(proxyFor(u('wss://x.test'), {})).toBeUndefined();
    expect(proxyFor(u('wss://x.test'), { HTTPS_PROXY: '  ' })).toBeUndefined();
  });

  it.each([
    ['*', 'wss://x.test', true],
    ['x.test', 'wss://x.test', true],
    ['x.test', 'wss://a.x.test', true],
    ['.x.test', 'wss://a.x.test', true],
    ['.x.test', 'wss://x.test', true],
    ['x.test', 'wss://notx.test', false],
    ['x.test:8443', 'wss://x.test:8443', true],
    ['x.test:8443', 'wss://x.test', false],
    ['10.0.0.5, other.test', 'wss://10.0.0.5', true],
    ['10.0.0.5 other.test', 'wss://other.test', true],
    ['[::1]', 'ws://[::1]:4747', true],
    ['unrelated.test', 'wss://x.test', false],
  ])('NO_PROXY=%s for %s: bypass=%s', (noProxy, url, bypass) => {
    const got = proxyFor(u(url), {
      HTTPS_PROXY: 'http://p:1',
      HTTP_PROXY: 'http://p:1',
      NO_PROXY: noProxy,
    });
    expect(got === undefined).toBe(bypass);
  });

  it('refuses a proxy kind it cannot speak, and hides a password in messages', () => {
    expect(() => parseProxyUrl('socks5://p:1080')).toThrow(/not supported/);
    expect(() => parseProxyUrl('http://')).toThrow(/not a valid URL/);
    expect(stripCredentials('http://me:secret@p:1')).toBe('http://***@p:1');
  });
});
