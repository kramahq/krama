import { existsSync, readFileSync } from 'node:fs';

/** The installers a server can hand out: `GET /install.sh` and `GET /install.ps1`. */
export type InstallScriptKind = 'sh' | 'ps1';

export interface InstallScriptValues {
  /** The server's public URL: where the runner attaches. */
  server: string;
  /** Where releases are downloaded from: `<base>/<version>/krama-<os>-<arch>` and `<base>/<version>/SHA256SUMS`. */
  releaseBase: string;
  /** A release folder under the base. Default `latest`. */
  version?: string;
  /**
   * The release public key (the base64 line of a minisign public key). The scripts check the signature of `SHA256SUMS` with
   * it. Absent or `UNSET`: the scripts say that nothing signed was checked and rely on the checksum alone.
   */
  releaseKey?: string;
}

/** Where releases come from unless the operator says otherwise. */
export const DEFAULT_RELEASE_BASE = 'https://github.com/kramahq/krama/releases';
export const DEFAULT_RELEASE_VERSION = 'latest/download';

export const INSTALL_CONTENT_TYPE: Record<InstallScriptKind, string> = {
  sh: 'text/x-shellscript; charset=utf-8',
  ps1: 'text/plain; charset=utf-8',
};

const templates = new Map<InstallScriptKind, string>();
function template(kind: InstallScriptKind): string {
  let t = templates.get(kind);
  if (t === undefined) {
    // `../scripts/` is this package's own folder of them; a bundle that carries this code (the `kramahq` package)
    // puts them in `runner-install/` beside itself instead.
    const own = new URL(`../scripts/install.${kind}`, import.meta.url);
    const bundled = new URL(`./runner-install/install.${kind}`, import.meta.url);
    t = readFileSync(existsSync(own) ? own : bundled, 'utf8');
    templates.set(kind, t);
  }
  return t;
}

/** A value that goes inside quotes in a script must be plain: a URL of safe characters, https (http only on loopback). */
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.\-_~:/[\]@%+=]+$/;
const SAFE_VERSION = /^[A-Za-z0-9._/-]{1,64}$/;
const SAFE_KEY = /^([A-Za-z0-9+/]{56}|UNSET)$/;

function plainUrl(label: string, value: string): string {
  const v = value.replace(/\/+$/, '');
  if (!SAFE_URL.test(v)) throw new Error(`${label} is not a plain web address`);
  const u = new URL(v);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
    throw new Error(`${label} must be https (http only for this machine)`);
  if (u.search || u.hash || u.username || u.password)
    throw new Error(`${label} must not carry a query, a fragment or credentials`);
  return v;
}

/**
 * The installer with this server's address filled in. The values are checked to be plain addresses first, so nothing a
 * caller passes can add a command to the script. The script holds no secret: the person signs in when it runs.
 */
export function renderInstallScript(kind: InstallScriptKind, values: InstallScriptValues): string {
  const server = plainUrl('The server address', values.server);
  const base = plainUrl('The release address', values.releaseBase);
  const version = values.version ?? DEFAULT_RELEASE_VERSION;
  if (!SAFE_VERSION.test(version) || version.includes('..'))
    throw new Error('The release version is not plain text');
  const releaseKey = values.releaseKey?.trim() || 'UNSET';
  if (!SAFE_KEY.test(releaseKey)) throw new Error('The release key is not a minisign public key');
  return template(kind)
    .replaceAll('__KRAMA_RELEASE_KEY__', releaseKey)
    .replaceAll('__KRAMA_SERVER__', server)
    .replaceAll('__KRAMA_RELEASE_BASE__', base)
    .replaceAll('__KRAMA_VERSION__', version);
}

/** The command the web app shows for each system. */
export function installCommand(kind: InstallScriptKind, server: string): string {
  const url = `${plainUrl('The server address', server)}/install.${kind}`;
  return kind === 'sh' ? `curl -fsSL ${url} | sh` : `irm ${url} | iex`;
}
