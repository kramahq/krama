import type { ObjectStoreConfig } from './config.js';
import type { ObjectStorage } from './storage.js';

/** Opens a store. Its client library is loaded only now, so an installation with files on disk loads neither. */
export async function openObjectStorage(c: ObjectStoreConfig): Promise<ObjectStorage> {
  if (c.kind === 's3') return new (await import('./s3.js')).S3Storage(c);
  return new (await import('./azure.js')).AzureStorage(c);
}
