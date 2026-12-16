import type { KeyStore, RunnerIdentity } from '@kramahq/runner-identity';
import { FileKeyStore } from '@kramahq/runner-identity';

/** The OS's protected store cannot be used here (no tool, no session, locked, refused). */
export class VaultUnavailableError extends Error {
  override name = 'VaultUnavailableError';
}

/**
 * One secret in an operating-system store. The value is a single line of base64url text, so every tool can take it on
 * its standard input without quoting. `get` is `undefined` when nothing is stored and throws `VaultUnavailableError` when
 * the store cannot be reached.
 */
export interface Vault {
  /** Said to the person: "macOS Keychain", "Windows DPAPI", "Secret Service". */
  readonly name: string;
  get(): Promise<string | undefined>;
  put(secret: string): Promise<void>;
  remove(): Promise<void>;
}

const encode = (identity: RunnerIdentity): string =>
  Buffer.from(JSON.stringify(identity), 'utf8').toString('base64url');

function decode(text: string): RunnerIdentity {
  const v = JSON.parse(Buffer.from(text.trim(), 'base64url').toString('utf8')) as RunnerIdentity;
  if (v.version !== 1 || !v.key?.privateJwk)
    throw new Error('The stored value is not a runner identity');
  return v;
}

/**
 * The runner's identity in the OS's protected store, with the owner-only file as the fallback where there is none (a
 * server with no desktop session, a locked keychain, no `secret-tool`). A save goes to the protected store when it can and
 * removes the file; when it cannot it writes the file and says so once, so the person knows where the key is.
 */
export class ProtectedKeyStore implements KeyStore {
  /** Where the identity was last read from or written to; for `status --verbose`. */
  where: string | undefined;

  constructor(
    readonly vault: Vault,
    private readonly fallback: FileKeyStore,
    private readonly fallbackName: string,
    private readonly onFallback: (why: string) => void = () => undefined,
  ) {}

  async load(): Promise<RunnerIdentity | undefined> {
    let failure: unknown;
    try {
      const held = await this.vault.get();
      if (held !== undefined) {
        this.where = this.vault.name;
        return decode(held);
      }
    } catch (e) {
      failure = e;
    }
    const file = await this.fallback.load();
    if (file) {
      this.where = this.fallbackName;
      return file;
    }
    // Nothing anywhere. If the store could not even be asked, say that rather than "not attached".
    if (failure && !(failure instanceof VaultUnavailableError)) throw failure;
    return undefined;
  }

  async save(identity: RunnerIdentity): Promise<void> {
    try {
      await this.vault.put(encode(identity));
      this.where = this.vault.name;
      await this.fallback.delete();
    } catch (e) {
      this.onFallback(e instanceof Error ? e.message : String(e));
      await this.fallback.save(identity);
      this.where = this.fallbackName;
    }
  }

  async delete(): Promise<void> {
    await this.vault.remove().catch(() => undefined);
    await this.fallback.delete();
    this.where = undefined;
  }
}
