import { readFile } from 'node:fs/promises';
import { EXIT_FAILED, EXIT_USAGE } from '../exit.js';
import type { Host } from '../host.js';
import { verifySignature } from './minisign.js';
import { releasePublicKey } from './release-key.js';

/**
 * `krama runner verify-release <file> <file.minisig>`: checks a signature against the release key built into this program.
 * The install scripts use it when minisign is not installed. Exit 0 and the signed comment when it matches.
 */
export async function verifyReleaseCommand(args: readonly string[], host: Host): Promise<number> {
  const [file, sig] = args;
  if (!file || !sig) {
    host.err('Usage: krama runner verify-release <file> <signature file>\n');
    return EXIT_USAGE;
  }
  const key = releasePublicKey();
  if (!key) {
    host.err(
      'This build of the runner has no release key built in, so it cannot check a signature.\n',
    );
    return EXIT_FAILED;
  }
  try {
    const { trustedComment } = verifySignature(
      await readFile(file),
      await readFile(sig, 'utf8'),
      key,
    );
    host.out(`Signature is good: ${trustedComment}\n`);
    return 0;
  } catch (e) {
    host.err(`${(e as Error).message}\n`);
    return EXIT_FAILED;
  }
}
