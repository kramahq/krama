/**
 * The release public key (minisign): the one thing about an update that the control plane cannot change. It is built into
 * every runner and written into the install scripts the server hands out. The private half lives only in the release
 * pipeline's secret store (`KRAMA_RELEASE_SIGNING_KEY`), never in a repository and never on the server.
 *
 * `UNSET` until the first release key is made (`node runner/runner-cli/scripts/release-sign.mjs keygen`, then a reviewed
 * change that puts the public key here). A runner with no key refuses every update and says why; an install script with no
 * key checks the download against its checksum only and says so. Change the key only with a release signed by the old one:
 * a runner that cannot verify a newer runner cannot update.
 *
 * A packaging step may build in another key (`KRAMA_RELEASE_PUBLIC_KEY` when it runs `scripts/package.mjs`): that is how a
 * test release or a self-hosted build of the runner is made.
 */
declare const __KRAMA_RELEASE_PUBLIC_KEY__: string | undefined;
export const RELEASE_PUBLIC_KEY: string =
  typeof __KRAMA_RELEASE_PUBLIC_KEY__ === 'string' ? __KRAMA_RELEASE_PUBLIC_KEY__ : 'UNSET';

/** The base64 line of a minisign public key (a bare line, or a key file), or `undefined` for `UNSET`. */
export function releaseKeyLine(text: string = RELEASE_PUBLIC_KEY): string | undefined {
  const line = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('untrusted comment:'));
  return line && line !== 'UNSET' && /^[A-Za-z0-9+/]{56}$/.test(line) ? line : undefined;
}
