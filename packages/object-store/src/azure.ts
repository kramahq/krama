import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient, RestError, type ContainerClient } from '@azure/storage-blob';
import type { ByteSpan, ObjectBody, ObjectStorage } from './storage.js';

export interface AzureStorageOptions {
  container: string;
  /** Put in front of every key; empty, or ends with `/`. */
  prefix: string;
  /** `https://<account>.blob.core.windows.net`: signed in with the default Azure chain (workload or managed identity). */
  accountUrl?: string;
  /** Holds an account key: used instead of `accountUrl`. */
  connectionString?: string;
}

/** A container that is not there is a mistake to report, never a missing object. */
const missing = (e: unknown): boolean =>
  e instanceof RestError && e.statusCode === 404 && e.code !== 'ContainerNotFound';

/** Azure Blob Storage, which has an API of its own. */
export class AzureStorage implements ObjectStorage {
  readonly location: string;
  private readonly container: ContainerClient;

  constructor(private readonly o: AzureStorageOptions) {
    let service: BlobServiceClient;
    if (o.connectionString) service = BlobServiceClient.fromConnectionString(o.connectionString);
    else if (o.accountUrl)
      service = new BlobServiceClient(o.accountUrl, new DefaultAzureCredential());
    else throw new Error('Azure Blob Storage needs an account URL or a connection string');
    this.container = service.getContainerClient(o.container);
    // Only the address: a connection string may carry a signature in the query of the URL it makes.
    const at = new URL(this.container.url);
    this.location = `${at.origin}${at.pathname}/${o.prefix}`;
  }

  private blob(key: string) {
    return this.container.getBlockBlobClient(this.o.prefix + key);
  }

  async put(key: string, body: ObjectBody): Promise<{ encrypted: boolean }> {
    const blob = this.blob(key);
    const done =
      'bytes' in body
        ? await blob.uploadData(body.bytes as Uint8Array<ArrayBuffer>)
        : await blob.uploadFile(body.file);
    return { encrypted: done.isServerEncrypted === true };
  }

  async get(key: string, range?: ByteSpan): Promise<Uint8Array | undefined> {
    if (range && range.end < range.start)
      return (await this.size(key)) === undefined ? undefined : new Uint8Array();
    try {
      const r = range
        ? await this.blob(key).download(range.start, range.end - range.start + 1)
        : await this.blob(key).download();
      const parts: Uint8Array[] = [];
      for await (const c of r.readableStreamBody ?? []) parts.push(c as unknown as Uint8Array);
      return new Uint8Array(Buffer.concat(parts));
    } catch (e) {
      if (missing(e)) return undefined;
      if (range && e instanceof RestError && e.statusCode === 416) return new Uint8Array();
      throw e;
    }
  }

  async stream(key: string): Promise<AsyncIterable<Uint8Array> | undefined> {
    try {
      const r = await this.blob(key).download();
      return r.readableStreamBody as unknown as AsyncIterable<Uint8Array>;
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
  }

  async size(key: string): Promise<number | undefined> {
    try {
      return (await this.blob(key).getProperties()).contentLength ?? 0;
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
  }

  async *list(prefix: string): AsyncIterable<string> {
    for await (const b of this.container.listBlobsFlat({ prefix: this.o.prefix + prefix }))
      yield b.name.slice(this.o.prefix.length);
  }

  async folders(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const at = this.o.prefix + prefix;
    for await (const i of this.container.listBlobsByHierarchy('/', { prefix: at }))
      if (i.kind === 'prefix') out.push(i.name.slice(at.length, -1));
    return out;
  }

  async remove(key: string): Promise<void> {
    await this.blob(key).deleteIfExists();
  }

  close(): void {}
}
