import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CommandRunner } from '../exec.js';
import { VaultUnavailableError, type Vault } from './vault.js';

const POWERSHELL = 'powershell.exe';
const BASE = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

/** Reads standard input, protects it for the current Windows user (DPAPI) and prints the protected text. */
export const PROTECT_SCRIPT =
  "$ErrorActionPreference='Stop'; $s=[Console]::In.ReadToEnd().Trim(); " +
  'ConvertTo-SecureString -String $s -AsPlainText -Force | ConvertFrom-SecureString';

/** Reads protected text from standard input and prints the secret. Fails for any other Windows user. */
export const UNPROTECT_SCRIPT =
  "$ErrorActionPreference='Stop'; $t=[Console]::In.ReadToEnd().Trim(); " +
  '$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR((ConvertTo-SecureString -String $t)); ' +
  'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } ' +
  'finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }';

/**
 * Windows Data Protection (DPAPI) through PowerShell's `ConvertTo-SecureString` and `ConvertFrom-SecureString`, which use the
 * current user's key when given none (no native module). The file holds only text that this Windows user can unprotect; the
 * secret goes to PowerShell on standard input, never in its arguments.
 */
export class DpapiVault implements Vault {
  readonly name = 'Windows DPAPI';

  constructor(
    private readonly run: CommandRunner,
    private readonly path: string,
  ) {}

  async get(): Promise<string | undefined> {
    let protectedText: string;
    try {
      protectedText = await readFile(this.path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    const r = await this.run(POWERSHELL, [...BASE, UNPROTECT_SCRIPT], { input: protectedText });
    if (r.code !== 0)
      throw new VaultUnavailableError(
        r.code === 127
          ? 'PowerShell was not found'
          : 'Windows could not unlock the key for this user',
      );
    return r.stdout.trim() || undefined;
  }

  async put(secret: string): Promise<void> {
    const r = await this.run(POWERSHELL, [...BASE, PROTECT_SCRIPT], { input: secret });
    const text = r.stdout.trim();
    if (r.code !== 0 || !text)
      throw new VaultUnavailableError(
        r.code === 127
          ? 'PowerShell was not found'
          : `Windows could not protect the key: ${r.stderr.trim()}`,
      );
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    try {
      await writeFile(tmp, `${text}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, this.path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async remove(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
