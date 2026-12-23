/** Which object store holds an installation's files. Of its credentials only an Azure connection string is in it. */
export type ObjectStoreConfig =
  | {
      kind: 's3';
      bucket: string;
      region: string;
      prefix: string;
      endpoint?: string;
      forcePathStyle?: boolean;
    }
  | {
      kind: 'azure';
      container: string;
      prefix: string;
      accountUrl?: string;
      connectionString?: string;
    };

export class ObjectStoreConfigError extends Error {}

const YES = ['1', 'true', 'yes'];
const NO = ['0', 'false', 'no'];

/**
 * Reads the `KRAMA_OBJECT_STORE*`, `KRAMA_S3_*` and `KRAMA_AZURE_*` settings. Nothing set means files stay on disk; a
 * store's settings without `KRAMA_OBJECT_STORE` are refused, since files would otherwise quietly go to the disk.
 */
export function readObjectStoreConfig(env: NodeJS.ProcessEnv): ObjectStoreConfig | undefined {
  const get = (name: string) => env[name]?.trim() || undefined;
  const need = (name: string, why: string) => {
    const v = get(name);
    if (!v) throw new ObjectStoreConfigError(`${name} is needed ${why}`);
    return v;
  };
  const url = (name: string) => {
    const v = get(name)?.replace(/\/+$/, '');
    if (v && !/^https?:\/\/[^\s/]+/.test(v))
      throw new ObjectStoreConfigError(`${name} must start with http:// or https://`);
    return v;
  };

  const kind = get('KRAMA_OBJECT_STORE')?.toLowerCase();
  if (!kind) {
    const stray = ['KRAMA_S3_BUCKET', 'KRAMA_AZURE_CONTAINER'].find(get);
    if (stray)
      throw new ObjectStoreConfigError(
        `${stray} is set but KRAMA_OBJECT_STORE is not: set it to s3 or azure`,
      );
    return undefined;
  }

  const raw = (get('KRAMA_OBJECT_STORE_PREFIX') ?? '').replace(/^\/+|\/+$/g, '');
  if (/[\\\s]/.test(raw) || (raw && raw.split('/').some((p) => ['', '.', '..'].includes(p))))
    throw new ObjectStoreConfigError(
      'KRAMA_OBJECT_STORE_PREFIX must be names joined by /, such as krama/production',
    );
  const prefix = raw ? `${raw}/` : '';

  if (kind === 's3') {
    const endpoint = url('KRAMA_S3_ENDPOINT');
    const path = get('KRAMA_S3_FORCE_PATH_STYLE')?.toLowerCase();
    if (path && ![...YES, ...NO].includes(path))
      throw new ObjectStoreConfigError('KRAMA_S3_FORCE_PATH_STYLE must be true or false');
    const region =
      get('KRAMA_S3_REGION') ??
      get('AWS_REGION') ??
      // A store of one's own has no regions, but signing a request needs a name.
      (endpoint ? 'us-east-1' : need('KRAMA_S3_REGION', 'for a bucket on AWS'));
    return {
      kind,
      bucket: need('KRAMA_S3_BUCKET', 'with KRAMA_OBJECT_STORE=s3'),
      region,
      prefix,
      ...(endpoint ? { endpoint } : {}),
      ...(path && YES.includes(path) ? { forcePathStyle: true } : {}),
    };
  }
  if (kind === 'azure') {
    const container = need('KRAMA_AZURE_CONTAINER', 'with KRAMA_OBJECT_STORE=azure');
    const connectionString = get('KRAMA_AZURE_CONNECTION_STRING');
    const accountUrl = url('KRAMA_AZURE_ACCOUNT_URL');
    if (!connectionString && !accountUrl)
      throw new ObjectStoreConfigError(
        'KRAMA_OBJECT_STORE=azure needs KRAMA_AZURE_ACCOUNT_URL (with workload or managed identity) or KRAMA_AZURE_CONNECTION_STRING',
      );
    return {
      kind,
      container,
      prefix,
      ...(connectionString ? { connectionString } : {}),
      ...(accountUrl ? { accountUrl } : {}),
    };
  }
  throw new ObjectStoreConfigError(`Invalid KRAMA_OBJECT_STORE "${kind}": use s3 or azure`);
}

/** Where a store keeps things, in a form that is safe to print: no credential, whatever the address it was given holds. */
export function describeObjectStore(c: ObjectStoreConfig): string {
  const address = (url: string) => {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
  };
  if (c.kind === 's3')
    return `s3://${c.endpoint ? `${address(c.endpoint)}/` : ''}${c.bucket}/${c.prefix}`;
  return `azure://${c.accountUrl ? `${address(c.accountUrl)}/` : ''}${c.container}/${c.prefix}`;
}
