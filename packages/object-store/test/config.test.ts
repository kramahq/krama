import { describe, expect, it } from 'vitest';
import { describeObjectStore, readObjectStoreConfig } from '../src/index.js';

describe('object store settings', () => {
  it('keeps files on disk when nothing is set', () => {
    expect(readObjectStoreConfig({})).toBeUndefined();
    expect(readObjectStoreConfig({ KRAMA_OBJECT_STORE: ' ' })).toBeUndefined();
  });

  it('reads a bucket on AWS, and one of another store', () => {
    expect(
      readObjectStoreConfig({
        KRAMA_OBJECT_STORE: 'S3',
        KRAMA_S3_BUCKET: 'files',
        AWS_REGION: 'eu-west-1',
        KRAMA_OBJECT_STORE_PREFIX: '/krama/prod/',
      }),
    ).toEqual({ kind: 's3', bucket: 'files', region: 'eu-west-1', prefix: 'krama/prod/' });
    expect(
      readObjectStoreConfig({
        KRAMA_OBJECT_STORE: 's3',
        KRAMA_S3_BUCKET: 'files',
        KRAMA_S3_ENDPOINT: 'http://seaweedfs:8333/',
        KRAMA_S3_FORCE_PATH_STYLE: 'true',
      }),
    ).toEqual({
      kind: 's3',
      bucket: 'files',
      region: 'us-east-1',
      prefix: '',
      endpoint: 'http://seaweedfs:8333',
      forcePathStyle: true,
    });
  });

  it('reads an Azure container', () => {
    expect(
      readObjectStoreConfig({
        KRAMA_OBJECT_STORE: 'azure',
        KRAMA_AZURE_CONTAINER: 'files',
        KRAMA_AZURE_ACCOUNT_URL: 'https://acme.blob.core.windows.net',
      }),
    ).toEqual({
      kind: 'azure',
      container: 'files',
      prefix: '',
      accountUrl: 'https://acme.blob.core.windows.net',
    });
  });

  it.each([
    [{ KRAMA_S3_BUCKET: 'files' }, 'KRAMA_OBJECT_STORE is not'],
    [{ KRAMA_OBJECT_STORE: 'gcs' }, 'use s3 or azure'],
    [{ KRAMA_OBJECT_STORE: 's3', AWS_REGION: 'x' }, 'KRAMA_S3_BUCKET is needed'],
    [{ KRAMA_OBJECT_STORE: 's3', KRAMA_S3_BUCKET: 'files' }, 'KRAMA_S3_REGION is needed'],
    [
      { KRAMA_OBJECT_STORE: 's3', KRAMA_S3_BUCKET: 'f', KRAMA_S3_ENDPOINT: 'seaweedfs:8333' },
      'KRAMA_S3_ENDPOINT must start with',
    ],
    [
      { KRAMA_OBJECT_STORE: 's3', AWS_REGION: 'x', KRAMA_S3_FORCE_PATH_STYLE: 'maybe' },
      'must be true or false',
    ],
    [{ KRAMA_OBJECT_STORE: 'azure', KRAMA_AZURE_CONTAINER: 'f' }, 'KRAMA_AZURE_ACCOUNT_URL'],
    [{ KRAMA_OBJECT_STORE: 's3', KRAMA_OBJECT_STORE_PREFIX: 'a/../b' }, 'names joined by /'],
  ])('refuses %j', (env, message) => {
    expect(() => readObjectStoreConfig(env)).toThrow(message);
  });

  it('describes a store without any credential', () => {
    const s3 = { kind: 's3', bucket: 'files', region: 'x', prefix: 'p/' } as const;
    expect(describeObjectStore(s3)).toBe('s3://files/p/');
    expect(describeObjectStore({ ...s3, endpoint: 'https://user:hidden@store:8333' })).toBe(
      's3://store:8333/files/p/',
    );
    const azure = { kind: 'azure', container: 'files', prefix: '' } as const;
    expect(describeObjectStore({ ...azure, connectionString: 'AccountKey=hidden' })).toBe(
      'azure://files/',
    );
    expect(describeObjectStore({ ...azure, accountUrl: 'https://a.example/x?sig=hidden' })).toBe(
      'azure://a.example/x/files/',
    );
  });
});
