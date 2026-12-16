import type { OrgId } from '@kramahq/contract';
import type { SecretResolver } from '@kramahq/engine';
import type { OrgSecretStore as BrokerSecretStore } from '@kramahq/runner-hub';
import type { OrgSecretService } from './service.js';

/**
 * What the broker reads (ADR-0035, ADR-0036): every organisation's values come from its own secret store. The built-in
 * organisation's environment (`KRAMA_SECRET_*`) is looked at first, as it always was; another organisation never sees it.
 * A value that cannot be read (a manager down, a key that changed) is reported by name and served as missing, so the
 * runner is told the secret is not there rather than given anything else.
 */
export function brokerSecretStore(o: {
  secrets: OrgSecretService;
  localOrg: OrgId;
  /** The server's environment resolver. */
  env: SecretResolver;
  onError?: ((e: unknown, where: string) => void) | undefined;
}): BrokerSecretStore {
  return async (orgId, ref) => {
    try {
      if (orgId === o.localOrg) {
        const fromEnv = await o.env.resolve(ref);
        if (fromEnv !== undefined) return fromEnv;
      }
      return await o.secrets.resolve(orgId as OrgId, ref);
    } catch (e) {
      o.onError?.(new Error(`secret ${ref} could not be read: ${(e as Error).name}`), 'secrets');
      return undefined;
    }
  };
}
