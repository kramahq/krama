import type { ExternalSecretBackend, OrgSecretSettings } from '@kramahq/engine';

/** An external secret manager failed or refused. Never carries a value, a token or the manager's own message. */
export class SecretBackendError extends Error {
  constructor(
    readonly kind: string,
    readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'SecretBackendError';
  }
}

export interface VaultOptions {
  address: string;
  mount: string;
  /** Under the mount: where this organisation's secrets are kept. */
  pathPrefix: string;
  namespace?: string | undefined;
  token: string;
  /** Egress-guarded in the server; tests may give another. */
  fetch: typeof fetch;
  timeoutMs?: number;
}

const segments = (path: string): string =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');

/**
 * HashiCorp Vault, KV version 2 (the first external secret manager). One secret is one KV entry `{ value }` at
 * `<mount>/data/<pathPrefix>/<key>`; deleting removes the entry with all its versions (`metadata`). A missing entry, or
 * one that was deleted, is "absent". Every other failure is an error that says what happened without echoing anything
 * the manager sent back.
 */
export class VaultKv2 implements ExternalSecretBackend {
  readonly kind = 'vault' as const;

  constructor(private readonly o: VaultOptions) {}

  describe(): string {
    return `Vault KV v2 at ${new URL(this.o.address).origin}, ${this.o.mount}/${this.o.pathPrefix}`;
  }

  private url(area: 'data' | 'metadata', key: string): string {
    const base = this.o.address.replace(/\/+$/, '');
    return `${base}/v1/${segments(this.o.mount)}/${area}/${segments(this.o.pathPrefix)}/${segments(key)}`;
  }

  private async call(
    method: string,
    area: 'data' | 'metadata',
    key: string,
    body?: unknown,
  ): Promise<{ status: number; json?: unknown }> {
    let res: Response;
    try {
      res = await this.o.fetch(this.url(area, key), {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
        headers: {
          'X-Vault-Token': this.o.token,
          ...(this.o.namespace ? { 'X-Vault-Namespace': this.o.namespace } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      // The reason may name a host or carry text from the network; the administrator needs only to know it did not answer.
      throw new SecretBackendError('unreachable', undefined, 'The secret manager did not answer');
    }
    if (res.status === 404) return { status: 404 };
    if (res.status === 401 || res.status === 403)
      throw new SecretBackendError(
        'denied',
        res.status,
        'The secret manager refused the token (it may be wrong, expired or without access to the path)',
      );
    if (res.status >= 300 || res.status < 200)
      throw new SecretBackendError(
        'failed',
        res.status,
        `The secret manager answered ${res.status}`,
      );
    if (res.status === 204) return { status: 204 };
    try {
      return { status: res.status, json: await res.json() };
    } catch {
      throw new SecretBackendError(
        'failed',
        res.status,
        'The secret manager sent an unreadable answer',
      );
    }
  }

  async read(key: string): Promise<string | undefined> {
    const r = await this.call('GET', 'data', key);
    if (r.status === 404) return undefined;
    const value = (r.json as { data?: { data?: { value?: unknown } } } | undefined)?.data?.data
      ?.value;
    return typeof value === 'string' ? value : undefined;
  }

  async write(key: string, value: string): Promise<void> {
    await this.call('POST', 'data', key, { data: { value } });
  }

  async remove(key: string): Promise<void> {
    await this.call('DELETE', 'metadata', key);
  }

  async exists(key: string): Promise<boolean> {
    // The latest version must be a live one: metadata of a deleted entry still answers 200, so ask its data.
    return (await this.read(key)) !== undefined;
  }
}

/** Where an organisation keeps Vault entries when it names no path: `krama/<org>`. */
export const defaultVaultPrefix = (orgId: string): string => `krama/${orgId}`;

/** A Vault setting, as the API and the service validate it. */
export type VaultSetting = NonNullable<OrgSecretSettings['vault']>;
