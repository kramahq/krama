import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { arch, hostname, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackendRegistry } from '@kramahq/agent-runtime';
import { LinkedRunner } from '@kramahq/runner-core';
import type { RunnerLinkOptions } from '@kramahq/runner-link';
import { rescueUrlFor } from '@kramahq/runner-protocol';
import {
  WebSocketConnectError,
  proxyFor,
  rescuePoller,
  rescueReason,
  stripCredentials,
  webSocketConnector,
} from '@kramahq/runner-ws';

/** Where the development endpoint of a control plane is (the server's `/api/v1/runners/connect`). */
export const CONNECT_PATH = '/api/v1/runners/connect';
export const RUNNER_ID_HEADER = 'x-krama-runner-id';

/**
 * The WebSocket address for a server address: `https://host` becomes `wss://host/api/v1/runners/connect`, `http://` and
 * `ws://` likewise, and an address that already names a path is kept.
 */
export function connectUrl(server: string): URL {
  const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `https://${server}`;
  const u = new URL(raw);
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:')
    throw new Error(`The server address must start with https:// or http:// (got ${u.protocol}//)`);
  if (u.pathname === '/' || u.pathname === '') u.pathname = CONNECT_PATH;
  return u;
}

const os = (): 'windows' | 'macos' | 'linux' =>
  platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'macos' : 'linux';

export interface DevRunnerOptions {
  /** The server's address (`https://krama.example.com`, or `http://127.0.0.1:4747` for development). */
  server: string;
  /** An admin bearer token of the organisation. Never put on a command line that others can read: use the environment. */
  token: string;
  /** Default: `rnr_dev_<host name>`. */
  runnerId?: string;
  /** Shown in the capabilities. Default: the host name. */
  name?: string;
  /** Extra organisation to act in (`X-Krama-Org`). */
  org?: string;
  /** Where agent configs, workspaces and the process ledger live. Default: a new temporary directory. */
  dataDir?: string;
  /** Backend descriptors to add to the built-in ones (JSON objects). */
  backends?: unknown[];
  /** Run a backend with a Node script instead of its binary: `{ 'a2a-demo': '/path/agent.js' }`. For development. */
  scripts?: Record<string, string>;
  ca?: string | Buffer | readonly (string | Buffer)[];
  caFile?: string;
  proxy?: string | false;
  env?: NodeJS.ProcessEnv;
  backoff?: RunnerLinkOptions['backoff'];
  /** One line per notable event, written for a person. */
  log?: (line: string) => void;
  /** Also say which proxy, CA files and session are used. */
  verbose?: boolean;
}

export interface DevRunner {
  readonly runner: LinkedRunner;
  readonly runnerId: string;
  /** Connects. Resolves with the first session, rejects when the server refuses for good. */
  start(): Promise<void>;
  /** Stops the agents and the connection. */
  stop(): Promise<void>;
}

/** A host name as part of a runner id. */
const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'host';

/**
 * A runner on this machine, connected to a control plane over a WebSocket, for development (M13.3a). It is the runner core
 * with the WebSocket connector and an admin token: runner identity and consent come with M13.3b and M13.3c, so this must not
 * be mistaken for the real `krama runner`.
 */
export function createDevRunner(o: DevRunnerOptions): DevRunner {
  const log = o.log ?? (() => undefined);
  const url = connectUrl(o.server);
  const runnerId = o.runnerId ?? `rnr_dev_${slug(hostname())}`;
  if (!/^rnr_[A-Za-z0-9_-]{1,100}$/.test(runnerId))
    throw new Error(
      `The runner id must look like rnr_laptop (letters, digits, - and _), got "${runnerId}"`,
    );
  const env = o.env ?? process.env;
  const catalog = BackendRegistry.withBuiltins();
  for (const b of o.backends ?? []) catalog.register(b, 'user');
  const scripts = o.scripts ?? {};
  for (const id of Object.keys(scripts))
    if (!catalog.get(id)) throw new Error(`--run names ${id}, which is not a known backend`);
  let dataDir = o.dataDir;
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  else dataDir = mkdtempSync(join(tmpdir(), 'krama-runner-'));

  const proxy = o.proxy === false ? undefined : o.proxy ? undefined : proxyFor(url, env);
  if (o.verbose) {
    log(`Server: ${url.href}`);
    log(
      o.proxy
        ? `Proxy: ${stripCredentials(o.proxy)} (from --proxy)`
        : proxy
          ? `Proxy: ${stripCredentials(proxy.href)} (from the environment)`
          : 'Proxy: none',
    );
    if (o.caFile) log(`Extra certificate authorities: ${o.caFile}`);
    if (env['NODE_EXTRA_CA_CERTS']) log(`NODE_EXTRA_CA_CERTS: ${env['NODE_EXTRA_CA_CERTS']}`);
  }

  let lastRefusal: string | undefined;
  const credential = {
    authorization: `Bearer ${o.token}`,
    [RUNNER_ID_HEADER]: runnerId,
    ...(o.org ? { 'x-krama-org': o.org } : {}),
  };
  const connect = webSocketConnector({
    url,
    env,
    headers: credential,
    ...(o.ca !== undefined ? { ca: o.ca } : {}),
    ...(o.caFile ? { caFile: o.caFile } : {}),
    ...(o.proxy !== undefined ? { proxy: o.proxy } : {}),
    userAgent: 'krama-runner-dev',
    onError: (e: WebSocketConnectError) => {
      // The link retries by itself; say why once per distinct problem, with what to do about it.
      const text = explain(e);
      if (text !== lastRefusal) log(text);
      lastRefusal = text;
    },
  });

  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_${randomBytes(10).toString('hex')}` as never },
      clock: { now: () => new Date() },
      // A secret reference names an environment variable of this machine; the value never leaves it.
      secrets: { resolve: (ref) => Promise.resolve(env[ref.replace(/^env:/, '')]) },
      dataDir,
      // The runtime reads `undefined` as "run the backend's own binary".
      ...(Object.keys(scripts).length
        ? {
            resolveCommand: ((d: { id: string }) =>
              scripts[d.id]
                ? { command: process.execPath, args: [scripts[d.id]!] }
                : undefined) as never,
          }
        : {}),
    },
    connect,
    runner: {
      id: runnerId as `rnr_${string}`,
      kind: 'client',
      version: '0.0.0',
      name: o.name ?? hostname(),
    },
    capabilities: {
      os: { platform: os(), arch: arch(), release: release().slice(0, 128) },
      backends: catalog
        .list()
        .map((b) => ({ id: b.id, installed: true, signedIn: 'unknown' as const })),
      labels: ['dev'],
      capacity: { maxAgents: 16, runningAgents: 0 },
      acceptsUnattended: false,
    },
    ...(o.backoff ? { backoff: o.backoff } : {}),
    // When the WebSocket is blocked, it says so over HTTPS (feature `rescue`), with the same credential, proxy and
    // certificate authorities, so the server lists it as reaching Krama through the fallback.
    rescue: {
      poll: rescuePoller({
        url: rescueUrlFor(url),
        env,
        headers: () => credential,
        ...(o.ca !== undefined ? { ca: o.ca } : {}),
        ...(o.caFile ? { caFile: o.caFile } : {}),
        ...(o.proxy !== undefined ? { proxy: o.proxy } : {}),
        userAgent: 'krama-runner-dev',
      }),
      classify: rescueReason,
      home: url,
    },
    onError: (e, where) =>
      log(`Problem in ${where}: ${e instanceof Error ? e.message : String(e)}`),
  });

  runner.link.on('session', (s) => {
    lastRefusal = undefined;
    log(
      s.status === 'resumed'
        ? `Connected again: the session ${o.verbose ? `${s.id} ` : ''}continues where it stopped.`
        : s.status === 'reset'
          ? `Connected: the server started a new session (${s.reason ?? 'the old one was lost'}).`
          : `Connected as ${runnerId}${o.verbose ? ` (session ${s.id}, protocol ${s.protocol})` : ''}.`,
    );
  });
  runner.link.on('disconnected', (d) =>
    log(`Connection lost${d.message ? `: ${d.message}` : ''}. Trying again.`),
  );
  runner.link.on('rejected', (r) =>
    log(`The server turned the runner away (${r.code}): ${r.message}`),
  );

  return {
    runner,
    runnerId,
    async start() {
      // Before anything is sent, what the runner uploads and what it never does, in the words of the attach page.
      for (const line of runner.uploadNoticeLines) log(line);
      log(`Connecting to ${url.origin}${url.pathname} as ${runnerId}...`);
      await runner.start();
    },
    stop: () => runner.shutdown(),
  };
}

/** What went wrong with one attempt, and what to do, in plain words. */
export function explain(e: WebSocketConnectError): string {
  switch (e.status) {
    case 401:
      return 'The server did not accept the token (401). Check the token: it must be an admin token of this server.';
    case 403:
      return 'The server refused this token (403). Connecting a runner needs the admin role.';
    case 404:
      return 'This server does not take runner connections (404). A development server must be started with --dev-runner-connect.';
    case 409:
      return 'Another organisation already uses this runner id (409). Choose another with --id.';
    case 429:
      return `The server has too many connections for this runner (429)${e.details.retryAfterMs ? `; trying again in ${Math.round(e.details.retryAfterMs / 1000)} s` : ''}.`;
    default:
      return `${e.message}${e.retryable ? '. Trying again.' : '. This will not get better by itself.'}`;
  }
}
