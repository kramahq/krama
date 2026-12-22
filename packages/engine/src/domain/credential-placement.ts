import type { BackendAuth, BackendAuthMode } from '@kramahq/contract';
import { DomainError } from './errors.js';

/**
 * Where a runner is (ADR-0035): in the server process, on a user's machine, or in a sandbox the service runs. The same
 * three names the runner protocol uses; the engine keeps its own copy because it imports no protocol.
 */
export type PlacementKind = 'inprocess' | 'client' | 'hosted';

export interface CredentialPlacementInput {
  /** The agent, as a person knows it. Named in the refusal. */
  agent: { name: string };
  backend: { id: string; auth?: BackendAuth | undefined };
  /** The mode the agent's definition or pack states. Absent: whatever the backend's own local login provides. */
  mode?: BackendAuthMode | undefined;
  /** The kind of the runner the agent would start on. */
  runner: PlacementKind;
  /**
   * The server is used by more than one person (sign-in is set up, or the organisation is not the built-in one). Its
   * own in-process runner then only uses credentials the organisation gave, never the machine's subscription login.
   */
  sharedServer?: boolean | undefined;
}

export type CredentialPlacementRefusal =
  /** A subscription login (stated, or the backend's default) on a hosted runner. */
  | 'subscription_on_hosted'
  /** A subscription login (stated, or the backend's default) on the in-process runner of a shared server. */
  | 'subscription_on_shared_server'
  /** The backend does not say how it signs in, so nothing proves a hosted agent would use an organisation credential. */
  | 'undeclared_on_hosted'
  /** The agent states a mode the backend does not offer. */
  | 'mode_not_supported';

export type CredentialPlacement =
  | { ok: true; mode: BackendAuthMode | undefined }
  | {
      ok: false;
      reason: CredentialPlacementRefusal;
      /** For a person: what is wrong and what to do, with no variable names. */
      message: string;
      /** For an administrator: the same with the modes and the variables they need. */
      detail: string;
    };

const LABEL: Record<BackendAuthMode, string> = {
  apiKey: 'an API key',
  cloudCredential: 'a cloud credential',
  subscriptionLogin: 'a subscription login',
};

/**
 * The credential rule of placement (ADR-0035, OD9): a hosted runner only uses credentials the organisation gave, so an
 * agent whose mode is `subscriptionLogin` is never placed on one. The mode is the agent's own statement, else the
 * backend's default (what its local login provides). Pure: it looks at nothing but its input. It is the engine's rule,
 * not the interface's, so a request that bypasses the UI meets it too.
 */
export function checkCredentialPlacement(i: CredentialPlacementInput): CredentialPlacement {
  const auth = i.backend.auth;
  const mode = i.mode ?? auth?.default;
  const name = i.agent.name;
  const offered = auth?.modes.map((m) => m.mode) ?? [];

  if (i.mode && auth && !offered.includes(i.mode))
    return {
      ok: false,
      reason: 'mode_not_supported',
      message: `${name} is set to use ${LABEL[i.mode]}, which its backend does not support. Change the agent's sign-in method.`,
      detail: `${i.backend.id} offers: ${offered.join(', ')}. The agent states authMode "${i.mode}".`,
    };

  const hostable = auth?.modes.filter((m) => m.mode !== 'subscriptionLogin') ?? [];
  const needs = (modes: readonly BackendAuthMode[]) =>
    auth?.modes
      .filter((m) => modes.includes(m.mode) && m.env.length)
      .map((m) => `${m.mode}: ${m.env.join(', ')}`)
      .join('; ');

  // On a server more than one person uses, the server's own runner signs in with what the organisation gave only: the
  // machine's subscription login belongs to whoever signed in on it, not to everyone who can start a run.
  if (i.runner === 'inprocess' && i.sharedServer && mode === 'subscriptionLogin') {
    const modes = hostable.map((m) => m.mode);
    const words = modes.map((m) => LABEL[m]).join(' or ');
    return {
      ok: false,
      reason: 'subscription_on_shared_server',
      message: modes.length
        ? `${name} cannot run on this server: a subscription login is not used on a shared server. It needs ${words}; add one in Settings \u2192 Credentials, or run it on your own machine.`
        : `${name} cannot run on this server: its backend only signs in with a subscription login, which is not used on a shared server. Run it on your own machine.`,
      detail: `${i.backend.id} ${i.mode ? 'is set to authMode "subscriptionLogin"' : 'uses a subscription login unless told otherwise'}, and this server is shared. Set authMode to ${modes.join(' or ') || 'a mode the backend offers'}${needs(['apiKey', 'cloudCredential']) ? ` (${needs(['apiKey', 'cloudCredential'])})` : ''}, or place it on a runner on the user's machine.`,
    };
  }

  if (i.runner !== 'hosted') return { ok: true, mode };

  if (!auth)
    return {
      ok: false,
      reason: 'undeclared_on_hosted',
      message: `${name} cannot run hosted: it does not say how it signs in. Run it on your own machine, or ask an administrator to set its sign-in method.`,
      detail: `The backend ${i.backend.id} declares no auth modes, so a hosted agent cannot be shown to use an organisation credential.`,
    };

  if (mode === 'subscriptionLogin')
    return {
      ok: false,
      reason: 'subscription_on_hosted',
      message: hostable.length
        ? `${name} needs an API key to run hosted; add one in Settings \u2192 Credentials. A personal subscription login only works on your own machine.`
        : `${name} cannot run hosted: its backend only signs in with a personal subscription, which works only on your own machine.`,
      detail: i.mode
        ? `The agent states authMode "subscriptionLogin". Set authMode to ${hostable.map((m) => m.mode).join(' or ') || 'a mode the backend offers'}${needs(['apiKey', 'cloudCredential']) ? ` (${needs(['apiKey', 'cloudCredential'])})` : ''}, or place it on a runner on the user's machine.`
        : `${i.backend.id} uses a subscription login unless told otherwise. Set the agent's authMode to ${hostable.map((m) => m.mode).join(' or ') || 'a mode the backend offers'}${needs(['apiKey', 'cloudCredential']) ? ` (${needs(['apiKey', 'cloudCredential'])})` : ''}, or place it on a runner on the user's machine.`,
    };

  return { ok: true, mode };
}

/** `checkCredentialPlacement`, as an error for the code that starts agents. */
export function assertCredentialPlacement(
  i: CredentialPlacementInput,
): BackendAuthMode | undefined {
  const r = checkCredentialPlacement(i);
  if (r.ok) return r.mode;
  throw new DomainError('credential_not_allowed', r.message, {
    agent: i.agent.name,
    backend: i.backend.id,
    reason: r.reason,
    detail: r.detail,
  });
}
