import { FileKeyStore, type KeyStore } from '@kramahq/runner-identity';
import type { CommandRunner } from '../exec.js';
import { files, type Dirs } from '../paths.js';
import { KeychainVault } from './macos.js';
import { SecretServiceVault } from './linux.js';
import { ProtectedKeyStore, type Vault } from './vault.js';
import { DpapiVault } from './windows.js';

export { ProtectedKeyStore, VaultUnavailableError, type Vault } from './vault.js';
export { KeychainVault } from './macos.js';
export { SecretServiceVault } from './linux.js';
export { DpapiVault, PROTECT_SCRIPT, UNPROTECT_SCRIPT } from './windows.js';

/** The OS store this platform has (ADR-0035): Keychain, DPAPI or the Secret Service. */
export function vaultFor(platform: NodeJS.Platform, run: CommandRunner, dirs: Dirs): Vault {
  if (platform === 'darwin') return new KeychainVault(run);
  if (platform === 'win32') return new DpapiVault(run, files(dirs).identityDpapi);
  return new SecretServiceVault(run);
}

/**
 * The runner's key store: the OS's protected store, falling back to a file only the user can read (`0600`) where there is
 * none. `onFallback` is told why, once per save.
 */
export function createKeyStore(o: {
  platform: NodeJS.Platform;
  run: CommandRunner;
  dirs: Dirs;
  onFallback?: (why: string) => void;
}): ProtectedKeyStore & KeyStore {
  return new ProtectedKeyStore(
    vaultFor(o.platform, o.run, o.dirs),
    new FileKeyStore(files(o.dirs).identityFile),
    'a file only you can read',
    o.onFallback,
  );
}
