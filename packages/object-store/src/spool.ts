import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Writes a stream to a file of its own under `dir` while hashing it, and hands the finished file to `use`; the file is gone
 * afterwards whatever happened. An object's key is the hash of its content, so the content has to be seen before it can be
 * sent, and it may be too large to hold in memory.
 */
export async function spool<T>(
  dir: string,
  chunks: AsyncIterable<Uint8Array>,
  onSize: (size: number) => void,
  use: (f: { file: string; size: number; sha256: string }) => Promise<T>,
): Promise<T> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.part`);
  try {
    const hash = createHash('sha256');
    let size = 0;
    const fh = await open(file, 'wx', 0o600);
    try {
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        onSize(size);
        hash.update(chunk);
        await fh.writeFile(chunk);
      }
    } finally {
      await fh.close();
    }
    return await use({ file, size, sha256: hash.digest('hex') });
  } finally {
    await rm(file, { force: true, maxRetries: 5, retryDelay: 50 });
  }
}
