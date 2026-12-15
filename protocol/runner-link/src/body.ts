/**
 * The body of one direction of an HTTP stream, as the application reads it. Bytes are handed on in order; each chunk
 * the reader takes is reported through `onConsumed`, which is when the link grants the sender more credit
 * (PROTOCOL.md section 6: credit follows what was handed on, not what was received).
 */
export class BodyReader implements AsyncIterable<Uint8Array> {
  private chunks: Uint8Array[] = [];
  private ended = false;
  private error: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly onConsumed: (bytes: number) => void) {}

  /** @internal */
  push(chunk: Uint8Array): void {
    if (this.ended || this.error) return;
    this.chunks.push(chunk);
    this.notify();
  }

  /** @internal */
  end(): void {
    this.ended = true;
    this.notify();
  }

  /** @internal */
  fail(error: Error): void {
    if (this.ended && this.chunks.length === 0) return;
    this.error = error;
    this.chunks = [];
    this.notify();
  }

  /** Bytes received but not yet read. */
  get buffered(): number {
    return this.chunks.reduce((n, c) => n + c.length, 0);
  }

  /** The next chunk, or `undefined` at the end of the body. Rejects when the stream was aborted. */
  async read(): Promise<Uint8Array | undefined> {
    for (;;) {
      if (this.error) throw this.error;
      const chunk = this.chunks.shift();
      if (chunk) {
        this.onConsumed(chunk.length);
        return chunk;
      }
      if (this.ended) return undefined;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (;;) {
      const chunk = await this.read();
      if (chunk === undefined) return;
      yield chunk;
    }
  }

  /** The whole body. */
  async bytes(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const c of this) parts.push(c);
    const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of parts) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  /** The whole body as UTF-8 text. */
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.bytes());
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}
