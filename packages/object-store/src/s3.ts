import { createReadStream } from 'node:fs';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { describeObjectStore } from './config.js';
import type { ByteSpan, ObjectBody, ObjectStorage } from './storage.js';

export interface S3StorageOptions {
  bucket: string;
  /** Put in front of every key; empty, or ends with `/`. */
  prefix: string;
  region: string;
  /** The address of an S3-compatible store (R2, SeaweedFS and others). Absent: AWS. */
  endpoint?: string;
  /** `endpoint/bucket/key` instead of `bucket.endpoint/key`, which stores without wildcard DNS need. */
  forcePathStyle?: boolean;
  /** Absent: the AWS default chain (environment, shared files, workload identity, instance role). */
  credentials?: S3ClientConfig['credentials'];
}

type AwsError = { name?: string; $metadata?: { httpStatusCode?: number } };

const missing = (e: unknown): boolean => {
  const { name, $metadata } = e as AwsError;
  // A bucket that is not there is a mistake to report, never a missing object.
  if (name === 'NoSuchBucket') return false;
  return name === 'NoSuchKey' || name === 'NotFound' || $metadata?.httpStatusCode === 404;
};

const pastEnd = (e: unknown): boolean => (e as AwsError).$metadata?.httpStatusCode === 416;

/** Amazon S3 and the stores that speak its API: Cloudflare R2, SeaweedFS and others. */
export class S3Storage implements ObjectStorage {
  readonly location: string;
  private readonly client: S3Client;

  constructor(private readonly o: S3StorageOptions) {
    this.location = describeObjectStore({ kind: 's3', ...o });
    this.client = new S3Client({
      region: o.region,
      ...(o.endpoint ? { endpoint: o.endpoint } : {}),
      ...(o.forcePathStyle ? { forcePathStyle: true } : {}),
      ...(o.credentials ? { credentials: o.credentials } : {}),
      // Not every S3-compatible store accepts the SDK's default checksums. Krama checks its own sha256.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private at(key: string): { Bucket: string; Key: string } {
    return { Bucket: this.o.bucket, Key: this.o.prefix + key };
  }

  async put(key: string, body: ObjectBody): Promise<{ encrypted: boolean }> {
    // One request for a small body, parts for a large one; a failed upload leaves no object and its parts are aborted.
    const done = await new Upload({
      client: this.client,
      params: { ...this.at(key), Body: 'bytes' in body ? body.bytes : createReadStream(body.file) },
      // S3 allows 10 000 parts.
      partSize: Math.max(8 * 1024 * 1024, 'size' in body ? Math.ceil(body.size / 9000) : 0),
      queueSize: 4,
    }).done();
    return { encrypted: !!done.ServerSideEncryption };
  }

  private async open(key: string, range?: ByteSpan) {
    try {
      const r = await this.client.send(
        new GetObjectCommand({
          ...this.at(key),
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }),
      );
      return r.Body;
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
  }

  async get(key: string, range?: ByteSpan): Promise<Uint8Array | undefined> {
    if (range && range.end < range.start)
      return (await this.size(key)) === undefined ? undefined : new Uint8Array();
    try {
      return await (await this.open(key, range))?.transformToByteArray();
    } catch (e) {
      if (range && pastEnd(e)) return new Uint8Array();
      throw e;
    }
  }

  async stream(key: string): Promise<AsyncIterable<Uint8Array> | undefined> {
    return (await this.open(key)) as unknown as AsyncIterable<Uint8Array> | undefined;
  }

  async size(key: string): Promise<number | undefined> {
    try {
      return (await this.client.send(new HeadObjectCommand(this.at(key)))).ContentLength ?? 0;
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
  }

  private async *pages(prefix: string, delimiter?: string) {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.o.bucket,
          Prefix: this.o.prefix + prefix,
          ...(delimiter ? { Delimiter: delimiter } : {}),
          ...(token ? { ContinuationToken: token } : {}),
        }),
      );
      yield page;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async *list(prefix: string): AsyncIterable<string> {
    for await (const page of this.pages(prefix))
      for (const o of page.Contents ?? []) if (o.Key) yield o.Key.slice(this.o.prefix.length);
  }

  async folders(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const skip = this.o.prefix.length + prefix.length;
    for await (const page of this.pages(prefix, '/'))
      for (const p of page.CommonPrefixes ?? []) if (p.Prefix) out.push(p.Prefix.slice(skip, -1));
    return out;
  }

  async remove(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand(this.at(key)));
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }

  close(): void {
    this.client.destroy();
  }
}
