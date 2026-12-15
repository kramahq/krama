import { readFileSync } from 'node:fs';
import * as tls from 'node:tls';

export interface CaOptions {
  /** Extra certificate authorities, as PEM text or bytes: trusted in addition to the usual ones. */
  ca?: string | Buffer | readonly (string | Buffer)[];
  /** A PEM file of extra authorities (a corporate proxy's or private CA's bundle). */
  caFile?: string;
}

/**
 * The certificate authorities for a connection, or `undefined` to leave Node's own: its built-in list plus the file in
 * `NODE_EXTRA_CA_CERTS` (read when the process starts) and, with `NODE_USE_SYSTEM_CA=1`, the operating system's store.
 * Extra authorities given as options are added to those, never used instead of them.
 */
export function certificateAuthorities(
  options: CaOptions,
  env: NodeJS.ProcessEnv = process.env,
): (string | Buffer)[] | undefined {
  const extra: (string | Buffer)[] = [];
  if (options.ca !== undefined)
    extra.push(...(Array.isArray(options.ca) ? options.ca : [options.ca]));
  if (options.caFile) {
    try {
      extra.push(readFileSync(options.caFile));
    } catch (e) {
      throw new Error(
        `Cannot read the CA file ${options.caFile}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`,
        { cause: e },
      );
    }
  }
  if (!extra.length) return undefined;
  return [...defaultAuthorities(env), ...extra];
}

function defaultAuthorities(env: NodeJS.ProcessEnv): string[] {
  const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  // Node 22.15 and later report what a default connection would trust, extra and system certificates included.
  if (get) return get('default');
  const base = [...tls.rootCertificates];
  const file = env['NODE_EXTRA_CA_CERTS'];
  if (file) {
    try {
      base.push(readFileSync(file, 'utf8'));
    } catch {
      /* Node itself reported an unreadable file at start. */
    }
  }
  return base;
}
