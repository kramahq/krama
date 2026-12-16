import type { Host } from '../host.js';
import { proxiedFetch } from '../net.js';
import { files } from '../paths.js';
import { readSettings } from '../settings.js';
import { releasePublicKey } from './release-key.js';
import { releaseBaseOf, targetName, type ReleaseClient } from './release.js';

/**
 * The client of the release host for this machine: the fixed address, the key built into the program, this machine's
 * target, and `fetch` through this machine's proxy and certificate authorities when it has any.
 */
export async function releaseClientFor(host: Host): Promise<ReleaseClient> {
  const base = releaseBaseOf(host.env);
  const target = targetName(host.platform, host.arch);
  if (!target) throw new Error(`No runner is published for ${host.platform} ${host.arch}`);
  const settings = await readSettings(files(host.dirs).settings);
  const net =
    host.fetch ??
    proxiedFetch({
      target: new URL(base),
      env: host.env,
      ...(settings?.proxy !== undefined ? { proxy: settings.proxy } : {}),
      ...(settings?.caFile ? { caFile: settings.caFile } : {}),
    }) ??
    fetch;
  return { fetch: net, base, key: releasePublicKey(), target };
}
