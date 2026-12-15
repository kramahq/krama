import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { DevRunnerOptions } from './dev-runner.js';

export const USAGE = `krama-runner connect --dev --server <url> [options]

Development only. Connects this machine as a runner to a Krama server that was started with --dev-runner-connect,
using an admin token. Attaching by signing in, a device key and a local policy come in later versions.

  --server <url>       The server, for example http://127.0.0.1:4747 or https://krama.example.com
  --token <token>      An admin token (better: set KRAMA_TOKEN, so it does not show in the process list)
  --id <rnr_name>      The runner's id (default rnr_dev_<host name>)
  --name <text>        A name to show (default: the host name)
  --org <org_id>       The organisation to act in, when the token belongs to more than one
  --data-dir <dir>     Where agent configs and workspaces live (default: a new temporary directory)
  --backend <file>     A backend descriptor (JSON) to add; may be repeated
  --run <id>=<script>  Run backend <id> with "node <script>" instead of its binary; may be repeated
  --ca-file <file>     Extra certificate authorities (PEM), for a private CA or a TLS-inspecting proxy
  --proxy <url>        An http:// or https:// proxy (HTTP CONNECT). Default: HTTPS_PROXY / HTTP_PROXY / NO_PROXY
  --verbose            Say which proxy, CA files and session are used
  --dev                Required: confirms this is the development entry point

Also read from the environment: KRAMA_TOKEN, NODE_EXTRA_CA_CERTS, HTTPS_PROXY, HTTP_PROXY, NO_PROXY.`;

export interface DevCommand {
  options: Omit<DevRunnerOptions, 'log'>;
}

/** The command line after `connect`. Throws an `Error` with a message fit to print when it cannot be used. */
export function parseDevArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DevCommand {
  let v;
  try {
    v = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        server: { type: 'string' },
        token: { type: 'string' },
        id: { type: 'string' },
        name: { type: 'string' },
        org: { type: 'string' },
        'data-dir': { type: 'string' },
        backend: { type: 'string', multiple: true },
        run: { type: 'string', multiple: true },
        'ca-file': { type: 'string' },
        proxy: { type: 'string' },
        verbose: { type: 'boolean' },
        dev: { type: 'boolean' },
      },
    }).values;
  } catch (e) {
    throw new Error((e as Error).message, { cause: e });
  }
  if (!v.dev)
    throw new Error(
      'Attaching a runner by signing in is not available yet. For development, add --dev and use an admin token.',
    );
  if (!v.server) throw new Error('--server is required');
  const token = v.token ?? env['KRAMA_TOKEN'];
  if (!token) throw new Error('A token is required: --token, or KRAMA_TOKEN in the environment');
  const backends: unknown[] = [];
  for (const f of v.backend ?? []) {
    try {
      backends.push(JSON.parse(readFileSync(f, 'utf8')));
    } catch (e) {
      throw new Error(`Cannot read the backend file ${f}: ${(e as Error).message}`, { cause: e });
    }
  }
  const scripts: Record<string, string> = {};
  for (const r of v.run ?? []) {
    const at = r.indexOf('=');
    if (at < 1 || at === r.length - 1)
      throw new Error(`--run expects <backend id>=<script>, got "${r}"`);
    scripts[r.slice(0, at)] = r.slice(at + 1);
  }
  return {
    options: {
      server: v.server,
      token,
      ...(v.id ? { runnerId: v.id } : {}),
      ...(v.name ? { name: v.name } : {}),
      ...(v.org ? { org: v.org } : {}),
      ...(v['data-dir'] ? { dataDir: v['data-dir'] } : {}),
      ...(backends.length ? { backends } : {}),
      ...(Object.keys(scripts).length ? { scripts } : {}),
      ...(v['ca-file'] ? { caFile: v['ca-file'] } : {}),
      ...(v.proxy ? { proxy: v.proxy } : {}),
      ...(v.verbose ? { verbose: true } : {}),
    },
  };
}
