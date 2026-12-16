import type { CommandRunner } from '../exec.js';
import { VaultUnavailableError, type Vault } from './vault.js';

const NOT_FOUND = 44; // errSecItemNotFound, as `security` exits

/**
 * The macOS Keychain, through the `security` tool that ships with the system (no native module). The secret never appears
 * in an argument list, where `ps` shows it to every user: it is written to `security -i`, which reads its commands from
 * standard input. The item is a generic password of the login keychain, so only this user's session can read it.
 */
export class KeychainVault implements Vault {
  readonly name = 'macOS Keychain';

  constructor(
    private readonly run: CommandRunner,
    private readonly service = 'krama-runner',
    private readonly account = 'identity',
  ) {}

  async get(): Promise<string | undefined> {
    const r = await this.run('security', [
      'find-generic-password',
      '-s',
      this.service,
      '-a',
      this.account,
      '-w',
    ]);
    if (r.code === NOT_FOUND) return undefined;
    if (r.code === 127) throw new VaultUnavailableError('The security tool was not found');
    if (r.code !== 0) throw new Error(`The Keychain refused: ${r.stderr.trim()}`);
    return r.stdout.trim() || undefined;
  }

  async put(secret: string): Promise<void> {
    if (/\s/.test(secret)) throw new Error('A stored value must be a single line without spaces');
    // `-U` updates an item that exists. The line below is standard input, not an argument.
    const r = await this.run('security', ['-i'], {
      input: `add-generic-password -U -s ${this.service} -a ${this.account} -l Krama-runner -w ${secret}\n`,
    });
    if (r.code === 127) throw new VaultUnavailableError('The security tool was not found');
    // `security -i` can report a failed command on stderr and still exit 0: read the value back.
    if ((await this.get().catch(() => undefined)) !== secret)
      throw new VaultUnavailableError(
        `The Keychain did not keep the key${r.stderr.trim() ? `: ${r.stderr.trim()}` : ''}`,
      );
  }

  async remove(): Promise<void> {
    const r = await this.run('security', [
      'delete-generic-password',
      '-s',
      this.service,
      '-a',
      this.account,
    ]);
    if (r.code !== 0 && r.code !== NOT_FOUND && r.code !== 127)
      throw new Error(`The Keychain refused: ${r.stderr.trim()}`);
  }
}
