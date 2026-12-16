import type { CommandRunner } from '../exec.js';
import { VaultUnavailableError, type Vault } from './vault.js';

/**
 * The Secret Service (GNOME Keyring, KWallet) through `secret-tool` from libsecret (no native module). The secret goes to
 * `secret-tool store` on standard input, never on the command line. Without a desktop session (a server over SSH) there is no
 * service to talk to: the caller falls back to the owner-only file.
 */
export class SecretServiceVault implements Vault {
  readonly name = 'Secret Service';
  private readonly attributes: string[];

  constructor(
    private readonly run: CommandRunner,
    service = 'krama-runner',
    account = 'identity',
  ) {
    this.attributes = ['service', service, 'account', account];
  }

  async get(): Promise<string | undefined> {
    const r = await this.run('secret-tool', ['lookup', ...this.attributes]);
    if (r.code === 127) throw new VaultUnavailableError('secret-tool is not installed');
    // `lookup` exits 1 with no output when there is no such item; a failure to reach the service says something on stderr.
    if (r.code !== 0) {
      if (r.stderr.trim()) throw new VaultUnavailableError(r.stderr.trim());
      return undefined;
    }
    return r.stdout.trim() || undefined;
  }

  async put(secret: string): Promise<void> {
    const r = await this.run('secret-tool', ['store', '--label=Krama runner', ...this.attributes], {
      input: secret,
    });
    if (r.code === 127) throw new VaultUnavailableError('secret-tool is not installed');
    if (r.code !== 0)
      throw new VaultUnavailableError(r.stderr.trim() || 'The Secret Service did not keep the key');
  }

  async remove(): Promise<void> {
    const r = await this.run('secret-tool', ['clear', ...this.attributes]);
    if (r.code !== 0 && r.code !== 127 && r.code !== 1 && r.stderr.trim())
      throw new Error(r.stderr.trim());
  }
}
