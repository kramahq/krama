import type { BackendAuth } from '@kramahq/contract';
import { describe, expect, it } from 'vitest';
import {
  DomainError,
  assertCredentialPlacement,
  checkCredentialPlacement,
  type PlacementKind,
} from '../../src/index.js';

const claude: BackendAuth = {
  default: 'subscriptionLogin',
  modes: [
    { mode: 'subscriptionLogin', description: 'login', env: [], options: [], confirmed: true },
    {
      mode: 'apiKey',
      description: 'key',
      env: ['ANTHROPIC_API_KEY'],
      options: [],
      confirmed: true,
    },
  ],
};
const gemini: BackendAuth = {
  default: 'apiKey',
  modes: [
    { mode: 'apiKey', description: 'key', env: ['GEMINI_API_KEY'], options: [], confirmed: true },
  ],
};
const onlyLogin: BackendAuth = {
  default: 'subscriptionLogin',
  modes: [{ mode: 'subscriptionLogin', description: 'x', env: [], options: [], confirmed: false }],
};
const input = (over: Partial<Parameters<typeof checkCredentialPlacement>[0]> = {}) => ({
  agent: { name: 'Reviewer' },
  backend: { id: 'a2a-claude', auth: claude },
  runner: 'hosted' as PlacementKind,
  ...over,
});

describe('credential placement: a subscription login is never placed on a hosted runner', () => {
  it('refuses the backend default when that is a subscription login, naming the agent and what to set', () => {
    const r = checkCredentialPlacement(input());
    expect(r).toMatchObject({ ok: false, reason: 'subscription_on_hosted' });
    if (r.ok) return;
    expect(r.message).toContain('Reviewer');
    expect(r.message).toContain('API key');
    expect(r.message).toContain('Settings \u2192 Credentials');
    // The administrator's text names the mode and the variable; the person's does not.
    expect(r.detail).toContain('authMode');
    expect(r.detail).toContain('ANTHROPIC_API_KEY');
    expect(r.message).not.toContain('ANTHROPIC_API_KEY');
  });

  it('refuses a stated subscription login', () => {
    const r = checkCredentialPlacement(input({ mode: 'subscriptionLogin' }));
    expect(r).toMatchObject({ ok: false, reason: 'subscription_on_hosted' });
  });

  it('accepts an API key or a cloud credential on a hosted runner', () => {
    expect(checkCredentialPlacement(input({ mode: 'apiKey' }))).toEqual({
      ok: true,
      mode: 'apiKey',
    });
    expect(
      checkCredentialPlacement(input({ backend: { id: 'a2a-antigravity', auth: gemini } })),
    ).toEqual({ ok: true, mode: 'apiKey' });
  });

  it('allows every mode off hosted runners, and a local default with no configuration', () => {
    for (const runner of ['inprocess', 'client'] as const) {
      expect(checkCredentialPlacement(input({ runner }))).toEqual({
        ok: true,
        mode: 'subscriptionLogin',
      });
      expect(checkCredentialPlacement(input({ runner, mode: 'apiKey' }))).toMatchObject({
        ok: true,
      });
    }
  });

  it('refuses a mode the backend does not offer, wherever it runs', () => {
    for (const runner of ['inprocess', 'client', 'hosted'] as const)
      expect(
        checkCredentialPlacement(
          input({ runner, mode: 'cloudCredential', backend: { id: 'a2a-codex', auth: gemini } }),
        ),
      ).toMatchObject({ ok: false, reason: 'mode_not_supported' });
  });

  it('refuses a hosted placement of a backend that declares nothing, but not a local one', () => {
    const noAuth = { id: 'a2a-custom' };
    expect(checkCredentialPlacement(input({ backend: noAuth }))).toMatchObject({
      ok: false,
      reason: 'undeclared_on_hosted',
    });
    expect(checkCredentialPlacement(input({ backend: noAuth, runner: 'client' }))).toEqual({
      ok: true,
      mode: undefined,
    });
  });

  it('says plainly when the backend has no hostable mode at all', () => {
    const r = checkCredentialPlacement(input({ backend: { id: 'x', auth: onlyLogin } }));
    expect(r).toMatchObject({ ok: false, reason: 'subscription_on_hosted' });
    if (!r.ok) expect(r.message).toContain('only signs in with a personal subscription');
  });

  it('throws a domain error that carries the agent, the backend and the reason', () => {
    try {
      assertCredentialPlacement(input());
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(DomainError);
      const d = e as DomainError;
      expect(d.code).toBe('credential_not_allowed');
      expect(d.problemCode).toBe('forbidden');
      expect(d.details).toMatchObject({
        agent: 'Reviewer',
        backend: 'a2a-claude',
        reason: 'subscription_on_hosted',
      });
    }
  });
});

describe('credential placement: a shared server never uses the machine’s subscription login', () => {
  const server = (over: Partial<Parameters<typeof checkCredentialPlacement>[0]> = {}) =>
    checkCredentialPlacement(input({ runner: 'inprocess', sharedServer: true, ...over }));

  it('refuses the backend default and a stated subscription login on the server’s own runner', () => {
    for (const mode of [undefined, 'subscriptionLogin'] as const) {
      const r = server(mode ? { mode } : {});
      expect(r).toMatchObject({ ok: false, reason: 'subscription_on_shared_server' });
      if (r.ok) return;
      expect(r.message).toContain('not used on a shared server');
      expect(r.message).toContain('an API key');
      expect(r.detail).toContain('Set authMode to apiKey');
      expect(r.detail).toContain('ANTHROPIC_API_KEY');
    }
  });

  it('names every mode that is not a subscription, and says so when there is none', () => {
    const withCloud: BackendAuth = {
      ...claude,
      modes: [
        ...claude.modes,
        { mode: 'cloudCredential', description: 'c', env: ['C'], options: [], confirmed: false },
      ],
    };
    const r = server({ backend: { id: 'a2a-x', auth: withCloud } });
    expect(!r.ok && r.message).toContain('an API key or a cloud credential');
    expect(!r.ok && r.detail).toContain('apiKey or cloudCredential');
    const only = server({ backend: { id: 'a2a-login', auth: onlyLogin } });
    expect(!only.ok && only.message).toContain('only signs in with a subscription login');
  });

  it('accepts a key or a cloud credential there', () => {
    expect(server({ mode: 'apiKey' })).toEqual({ ok: true, mode: 'apiKey' });
    expect(server({ backend: { id: 'a2a-gemini', auth: gemini } })).toEqual({
      ok: true,
      mode: 'apiKey',
    });
  });

  it('leaves one person’s install and people’s own machines as they were', () => {
    expect(checkCredentialPlacement(input({ runner: 'inprocess' }))).toEqual({
      ok: true,
      mode: 'subscriptionLogin',
    });
    expect(server({ runner: 'client' })).toEqual({ ok: true, mode: 'subscriptionLogin' });
  });
});
