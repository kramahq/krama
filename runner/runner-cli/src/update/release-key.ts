import { RELEASE_PUBLIC_KEY, releaseKeyLine } from '@kramahq/runner-protocol';
import { parsePublicKey, type PublicKey } from './minisign.js';

export { RELEASE_PUBLIC_KEY };

/** The release key built into this program, or `undefined` when none is (`UNSET`): then no update can be checked. */
export function releasePublicKey(text: string = RELEASE_PUBLIC_KEY): PublicKey | undefined {
  const line = releaseKeyLine(text);
  return line ? parsePublicKey(line) : undefined;
}
