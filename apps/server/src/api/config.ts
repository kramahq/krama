import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MAX_ATTACHMENTS, type StoredConnection } from '@kramahq/engine';
import {
  ObjectStoreConfigError,
  readObjectStoreConfig,
  type ObjectStoreConfig,
} from '@kramahq/object-store';
import { SecretBox } from '@kramahq/store';
import { IdentityFileError, readIdentityFile, type IdentityFile } from '../identity/directory.js';
import { HostedConfigError, readHostedConfig, type HostedConfig } from '../agents/hosted-config.js';
import {
  policyFile,
  policyFromEnv,
  readPolicyFile,
  resolvePolicy,
  type PolicyFile,
  type ServerPolicy,
} from './policy.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface ServerConfig {
  /** Database, artifacts, agent configs, workspaces, the token file, `policy.json`. */
  home: string;
  host: string;
  port: number;
  /** The static bearer token every non-public route requires (D11). */
  token: string;
  /** `true` when the token was generated and written to `<home>/token` on this start. */
  tokenGenerated: boolean;
  /** The token came from a flag or the environment, not from `<home>/token`. */
  tokenGiven?: boolean;
  policy: ServerPolicy;
  /** Where the policy came from, for `/settings` and the startup line. */
  policySources: string[];
  /** Browser origins allowed by CORS. Empty = same-origin only (loopback origins are always allowed). */
  corsOrigins: string[];
  /** Largest JSON body, in bytes. */
  bodyLimit: number;
  /**
   * A Postgres connection string. Absent (the default): the embedded database under `<home>/db`. It holds a password,
   * so it is never logged or returned by the API.
   */
  databaseUrl?: string;
  /**
   * What to do with runs that were being driven when the process died. `auto` (default): mark them `interrupted` and restart
   * their orchestrators with a note that this is a new process. `manual`: mark them `interrupted` and leave them for a person
   * to resume. Set with `--recovery auto|manual` or `KRAMA_RECOVERY`.
   */
  recovery: 'auto' | 'manual';
  /** Pack directories to load at start, besides the packs already installed under `<home>` (`--pack`, `KRAMA_PACKS`). Absolute. */
  packs: string[];
  /** Folder holding the built web app (`--ui-dir`, `KRAMA_UI_DIR`, else the caller's default). Absent: no web app is served. */
  uiDir?: string;
  /** `--print-link`: show the sign-in link at start-up even when the output is not a terminal. */
  printLink: boolean;
  /** Files people attach to runs. */
  attachments: AttachmentsConfig;
  /**
   * Development only (`--dev-runner-connect`, `KRAMA_DEV_RUNNER_CONNECT=1`): accept runner connections on
   * `/api/v1/runners/connect` from a caller with an admin bearer token, and start agents on a connected runner in
   * preference to the in-process one. Runner identity comes with ADR-0038; until then this is off.
   */
  devRunnerConnect: boolean;
  /**
   * The address agents use to reach this server, when it is not the one it listens on (`--public-url`,
   * `KRAMA_PUBLIC_URL`): download links handed to agents on other machines are built from it.
   */
  publicUrl?: string;
  /**
   * Where the runner installers download releases from (`--runner-release-url`, `KRAMA_RUNNER_RELEASE_URL`), written
   * into `GET /install.sh` and `GET /install.ps1`. Absent: the project's own releases.
   */
  runnerReleaseUrl?: string;
  /**
   * Sign-in with identity providers (ADR-0038), from the identity file (`--identity`, `KRAMA_IDENTITY_FILE`, else
   * `<home>/identity.json` when present). Its connections hold credentials read from the environment, so this is never
   * logged or returned by the API.
   */
  identity?: { file: string; connections: StoredConnection[]; session?: IdentityFile['session'] };
  /**
   * The key that encrypts identity secrets in the database (`KRAMA_IDENTITY_KEY`, 32 bytes as base64). Absent:
   * `<home>/identity.key`. Never logged or returned by the API.
   */
  identityKey?: Uint8Array;
  /**
   * Keys the identity key replaced (`KRAMA_IDENTITY_KEY_PREVIOUS`, comma-separated, issue #90): what the database is
   * sealed with under one of them is sealed again with the identity key at start. Never logged or returned by the API.
   */
  identityKeyPrevious?: Uint8Array[];
  /**
   * Several servers share one Postgres database (`--replicas`, `KRAMA_REPLICAS=1`; M13.6b): each drives the runs it started,
   * holds the runners that connected to it, and reaches what the others hold. Absent (the default): this server is alone.
   * Needs `databaseUrl`.
   */
  replicas?: {
    /** Names this server in the logs and its replica id (the pod name on Kubernetes). Default: the host name. */
    name: string;
    /** How long a run's lease lasts without a renewal, in milliseconds (`KRAMA_REPLICA_LEASE_SECONDS`, default 30 s). */
    leaseMs?: number;
    /** How often this server says it is alive (`KRAMA_REPLICA_HEARTBEAT_SECONDS`, default 5 s). */
    heartbeatMs?: number;
  };
  /**
   * Hosted placement (M13.4a): runs of the chosen packs get a sandbox each, through the Docker or Kubernetes provisioner.
   * Absent (the default): every agent runs on the in-process runner.
   */
  hosted?: HostedConfig;
  /**
   * Prometheus metrics at `GET /metrics` (`--metrics`, `KRAMA_METRICS=1`; M13.6c): the sandbox queue, warm and active
   * sandboxes per organisation, and the time to a sandbox. Absent (the default): the route does not exist. Beyond loopback
   * it needs a bearer token (`KRAMA_METRICS_TOKEN`), because the figures name organisations.
   */
  metrics?: { token?: string };
  /**
   * Keeps artifacts, transcript bodies and snapshots in object storage (`KRAMA_OBJECT_STORE=s3` or `azure`, with the
   * settings of `readObjectStoreConfig`). Absent (the default): files under `<home>`.
   */
  objectStore?: ObjectStoreConfig;
}

export type AttachmentDelivery = 'workspace' | 'reference' | 'both';

export interface AttachmentsConfig {
  /** Largest single upload in bytes (`--max-upload-mb`, `KRAMA_MAX_UPLOAD_MB`; default 100). */
  maxUploadBytes: number;
  /** Most files on one run. */
  maxPerRun: number;
  /** Most bytes on one run in all (`--max-attachments-mb`, `KRAMA_MAX_ATTACHMENTS_MB`; default 500). */
  maxTotalBytes: number;
  /**
   * How agents get a run's files (`--attachments`, `KRAMA_ATTACHMENTS`). Absent: decided when the server is composed,
   * from what the artifact store can do (`workspace` unless it can presign URLs).
   */
  delivery?: AttachmentDelivery;
  /** Hard-link files into workspaces instead of copying them (`--attachments-link`, `KRAMA_ATTACHMENTS_LINK=1`). */
  link: boolean;
}

const MB = 1000 * 1000;
export const DEFAULT_MAX_UPLOAD_MB = 100;
export const DEFAULT_MAX_ATTACHMENTS_MB = 500;

export const DEFAULT_PORT = 4747;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
export const isLoopback = (host: string): boolean => LOOPBACK.has(host);

export interface ConfigInput {
  /** Process arguments after the executable and script (`--port 4747 ...`). */
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Where the built web app is when neither `--ui-dir` nor `KRAMA_UI_DIR` says (the CLI looks next to its own code). */
  defaultUiDir?: string | undefined;
}

const OPTIONS = {
  home: { type: 'string' },
  'database-url': { type: 'string' },
  pack: { type: 'string', multiple: true },
  host: { type: 'string' },
  port: { type: 'string' },
  token: { type: 'string' },
  policy: { type: 'string' },
  'allow-remote': { type: 'boolean' },
  cors: { type: 'string', multiple: true },
  'allowed-backends': { type: 'string' },
  'delegation-mode': { type: 'string' },
  'delegation-proxy': { type: 'string' },
  'external-hosts': { type: 'string' },
  recovery: { type: 'string' },
  'ui-dir': { type: 'string' },
  'no-ui': { type: 'boolean' },
  'print-link': { type: 'boolean' },
  'max-upload-mb': { type: 'string' },
  'max-attachments-mb': { type: 'string' },
  attachments: { type: 'string' },
  'attachments-link': { type: 'boolean' },
  'public-url': { type: 'string' },
  'runner-release-url': { type: 'string' },
  'dev-runner-connect': { type: 'boolean' },
  replicas: { type: 'boolean' },
  identity: { type: 'string' },
  provisioner: { type: 'string' },
  'runner-image': { type: 'string' },
  'runner-control-url': { type: 'string' },
  'docker-host': { type: 'string' },
  'hosted-packs': { type: 'string' },
  kubeconfig: { type: 'string' },
  'k8s-mode': { type: 'string' },
  'hosted-auto': { type: 'boolean' },
  metrics: { type: 'boolean' },
  'official-source': { type: 'string' },
  'official-source-sha': { type: 'string' },
} as const;

/** A positive number of megabytes from a flag or variable, as bytes. */
function megabytes(raw: string | undefined, fallback: number, what: string): number {
  if (raw === undefined || raw.trim() === '') return fallback * MB;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0)
    throw new ConfigError(`Invalid ${what}: "${raw}" is not a positive number of megabytes`);
  return Math.floor(n * MB);
}

/**
 * Builds the server configuration. Precedence per setting: built-in default, then `policy.json`, then `KRAMA_*`
 * environment variables, then command-line flags. Binds to loopback unless `--allow-remote` is given, and always
 * requires a token (D11): one is generated into `<home>/token` (mode 0600) when none is supplied.
 */
export function loadConfig(input: ConfigInput = {}): ServerConfig {
  const env = input.env ?? process.env;
  let args;
  try {
    args = parseArgs({ args: [...(input.argv ?? [])], options: OPTIONS, strict: true }).values;
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }

  const home = resolve(args.home ?? env['KRAMA_HOME'] ?? join(homedir(), '.krama'));
  const host = args.host ?? env['KRAMA_HOST'] ?? '127.0.0.1';
  const allowRemote = args['allow-remote'] === true || env['KRAMA_ALLOW_REMOTE'] === '1';
  if (!isLoopback(host) && !allowRemote)
    throw new ConfigError(
      `Refusing to listen on ${host}: the server binds to loopback unless --allow-remote is given`,
    );

  const rawPort = args.port ?? env['KRAMA_PORT'];
  const port = rawPort === undefined ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new ConfigError(`Invalid port: ${rawPort}`);

  // Token: flag, env, an existing token file, else generate one.
  const tokenFile = join(home, 'token');
  let token = args.token ?? env['KRAMA_TOKEN'];
  let tokenGenerated = false;
  const tokenGiven = Boolean(token);
  if (token === undefined && existsSync(tokenFile)) token = readFileSync(tokenFile, 'utf8').trim();
  if (!token) {
    if (args.replicas === true || env['KRAMA_REPLICAS']?.trim() === '1')
      throw new ConfigError(
        'Several servers must accept the same access token, and each would make one of its own: set KRAMA_TOKEN (or --token) with --replicas',
      );
    token = randomBytes(24).toString('base64url');
    mkdirSync(home, { recursive: true });
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    tokenGenerated = true;
  }
  if (token.length < 16) throw new ConfigError('The token must be at least 16 characters');

  // Policy layers.
  const sources: string[] = ['built-in defaults'];
  const layers: (PolicyFile | undefined)[] = [];
  const explicit = args.policy ?? env['KRAMA_POLICY'];
  const policyPath = explicit
    ? isAbsolute(explicit)
      ? explicit
      : resolve(explicit)
    : join(home, 'policy.json');
  if (explicit || existsSync(policyPath)) {
    layers.push(readPolicyFile(policyPath));
    sources.push(policyPath);
  }
  const fromEnv = policyFromEnv(env);
  if (Object.keys(fromEnv).length) {
    layers.push(fromEnv);
    sources.push('environment');
  }
  const flags: Record<string, unknown> = {};
  if (args['allowed-backends'])
    flags['allowedBackends'] = args['allowed-backends']
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  if (args['external-hosts'])
    flags['externalHosts'] = args['external-hosts']
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const delegation: Record<string, unknown> = {};
  if (args['delegation-mode']) delegation['mode'] = args['delegation-mode'];
  if (args['delegation-proxy']) delegation['proxy'] = args['delegation-proxy'];
  if (Object.keys(delegation).length) flags['delegation'] = delegation;
  const officialUrl = args['official-source']?.trim();
  const officialSha = args['official-source-sha']?.trim();
  if (officialUrl && /^(off|false|0|none)$/i.test(officialUrl)) flags['officialSource'] = false;
  else if (officialUrl || officialSha)
    flags['officialSource'] = {
      ...(officialUrl ? { url: officialUrl } : {}),
      ...(officialSha ? { sha: officialSha } : {}),
    };
  if (Object.keys(flags).length) {
    const r = policyFile.safeParse(flags);
    if (!r.success)
      throw new ConfigError(
        'Invalid policy flag: ' +
          r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    layers.push(r.data);
    sources.push('command line');
  }

  const rawRecovery = (args.recovery ?? env['KRAMA_RECOVERY'])?.trim().toLowerCase() || 'auto';
  if (rawRecovery !== 'auto' && rawRecovery !== 'manual')
    throw new ConfigError(`Invalid recovery mode "${rawRecovery}": use auto or manual`);

  const databaseUrl = (args['database-url'] ?? env['KRAMA_DATABASE_URL'])?.trim() || undefined;
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl))
    throw new ConfigError('The database URL must start with postgres:// or postgresql://');

  // Flags first, then the environment's path list (`;` on Windows, `:` elsewhere); a directory named twice is loaded once.
  const packs = [
    ...new Set(
      [...(args.pack ?? []), ...(env['KRAMA_PACKS']?.split(delimiter) ?? [])]
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => resolve(p)),
    ),
  ];

  // The web app: off with --no-ui or KRAMA_UI=0; else the flag, the variable, then the caller's default.
  const uiOff = args['no-ui'] === true || env['KRAMA_UI']?.trim() === '0';
  const uiPath = (args['ui-dir'] ?? env['KRAMA_UI_DIR'] ?? input.defaultUiDir)?.trim();
  const uiDir = !uiOff && uiPath ? resolve(uiPath) : undefined;

  const rawDelivery = (args.attachments ?? env['KRAMA_ATTACHMENTS'])?.trim().toLowerCase();
  if (rawDelivery && !['workspace', 'reference', 'both'].includes(rawDelivery))
    throw new ConfigError(
      `Invalid attachments mode "${rawDelivery}": use workspace, reference or both`,
    );
  const publicUrl = (args['public-url'] ?? env['KRAMA_PUBLIC_URL'])?.trim().replace(/\/+$/, '');
  if (publicUrl && !/^https?:\/\//.test(publicUrl))
    throw new ConfigError('The public URL must start with http:// or https://');

  const runnerReleaseUrl = (args['runner-release-url'] ?? env['KRAMA_RUNNER_RELEASE_URL'])
    ?.trim()
    .replace(/\/+$/, '');
  if (runnerReleaseUrl && !/^https:\/\//.test(runnerReleaseUrl))
    throw new ConfigError('The runner release URL must start with https://');

  const devRunnerConnect =
    args['dev-runner-connect'] === true || env['KRAMA_DEV_RUNNER_CONNECT']?.trim() === '1';
  // The runner presents an admin token. Over plain HTTP that is acceptable only on this machine.
  if (devRunnerConnect && !isLoopback(host) && !publicUrl?.startsWith('https://'))
    throw new ConfigError(
      '--dev-runner-connect sends an admin token to this server: use it on loopback, or set --public-url to an https:// address',
    );

  const explicitIdentity = (args.identity ?? env['KRAMA_IDENTITY_FILE'])?.trim();
  const identityPath = explicitIdentity ? resolve(explicitIdentity) : join(home, 'identity.json');
  let identity: ServerConfig['identity'];
  if (explicitIdentity || existsSync(identityPath)) {
    try {
      identity = { file: identityPath, ...readIdentityFile(identityPath, env) };
    } catch (e) {
      if (e instanceof IdentityFileError) throw new ConfigError(e.message);
      throw e;
    }
    if (!identity.session) delete identity.session;
  }
  let identityKey: Uint8Array | undefined;
  const rawIdentityKey = env['KRAMA_IDENTITY_KEY']?.trim();
  if (rawIdentityKey)
    try {
      identityKey = SecretBox.parseKey(rawIdentityKey);
    } catch {
      throw new ConfigError('KRAMA_IDENTITY_KEY must be 32 bytes written as base64');
    }

  let identityKeyPrevious: Uint8Array[] | undefined;
  const rawPrevious = env['KRAMA_IDENTITY_KEY_PREVIOUS']
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawPrevious?.length) {
    if (!identityKey)
      throw new ConfigError(
        'KRAMA_IDENTITY_KEY_PREVIOUS names the keys a new KRAMA_IDENTITY_KEY replaces: set KRAMA_IDENTITY_KEY too',
      );
    try {
      identityKeyPrevious = rawPrevious.map((k) => SecretBox.parseKey(k));
    } catch {
      throw new ConfigError(
        'Each KRAMA_IDENTITY_KEY_PREVIOUS key must be 32 bytes written as base64',
      );
    }
  }

  let replicas: ServerConfig['replicas'];
  if (args.replicas === true || env['KRAMA_REPLICAS']?.trim() === '1') {
    if (!databaseUrl)
      throw new ConfigError(
        'Several servers need a shared Postgres database: set --database-url (or KRAMA_DATABASE_URL) with --replicas',
      );
    const seconds = (name: string): number | undefined => {
      const raw = env[name]?.trim();
      if (!raw) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0)
        throw new ConfigError(`Invalid ${name}: "${raw}" is not a positive number of seconds`);
      return Math.round(n * 1000);
    };
    const leaseMs = seconds('KRAMA_REPLICA_LEASE_SECONDS');
    const heartbeatMs = seconds('KRAMA_REPLICA_HEARTBEAT_SECONDS');
    replicas = {
      name: (env['KRAMA_REPLICA_NAME']?.trim() || hostname())
        .replace(/[^A-Za-z0-9_-]/g, '-')
        .slice(0, 48),
      ...(leaseMs ? { leaseMs } : {}),
      ...(heartbeatMs ? { heartbeatMs } : {}),
    };
  }

  let hosted: HostedConfig | undefined;
  try {
    hosted = readHostedConfig(args, env, { port, publicUrl });
  } catch (e) {
    if (e instanceof HostedConfigError) throw new ConfigError(e.message);
    throw e;
  }

  let metrics: ServerConfig['metrics'];
  if (args.metrics === true || /^(1|true|yes)$/i.test(env['KRAMA_METRICS']?.trim() ?? '')) {
    const mtoken = env['KRAMA_METRICS_TOKEN']?.trim();
    if (!mtoken && !isLoopback(host))
      throw new ConfigError(
        'Metrics name organisations: set KRAMA_METRICS_TOKEN (a bearer token for the scraper) when the server is not on loopback',
      );
    metrics = mtoken ? { token: mtoken } : {};
  }

  let objectStore: ObjectStoreConfig | undefined;
  try {
    objectStore = readObjectStoreConfig(env);
  } catch (e) {
    if (e instanceof ObjectStoreConfigError) throw new ConfigError(e.message);
    throw e;
  }
  const link = args['attachments-link'] === true || env['KRAMA_ATTACHMENTS_LINK']?.trim() === '1';
  if (link && objectStore)
    throw new ConfigError(
      'Files in object storage cannot be hard-linked into workspaces: leave out --attachments-link (KRAMA_ATTACHMENTS_LINK)',
    );

  return {
    home,
    host,
    packs,
    ...(objectStore ? { objectStore } : {}),
    ...(hosted ? { hosted } : {}),
    ...(metrics ? { metrics } : {}),
    ...(replicas ? { replicas } : {}),
    ...(identity ? { identity } : {}),
    ...(identityKey ? { identityKey } : {}),
    ...(identityKeyPrevious ? { identityKeyPrevious } : {}),
    attachments: {
      maxUploadBytes: megabytes(
        args['max-upload-mb'] ?? env['KRAMA_MAX_UPLOAD_MB'],
        DEFAULT_MAX_UPLOAD_MB,
        'upload limit',
      ),
      maxPerRun: DEFAULT_MAX_ATTACHMENTS,
      maxTotalBytes: megabytes(
        args['max-attachments-mb'] ?? env['KRAMA_MAX_ATTACHMENTS_MB'],
        DEFAULT_MAX_ATTACHMENTS_MB,
        'attachments limit',
      ),
      ...(rawDelivery ? { delivery: rawDelivery as AttachmentDelivery } : {}),
      link,
    },
    ...(publicUrl ? { publicUrl } : {}),
    ...(runnerReleaseUrl ? { runnerReleaseUrl } : {}),
    ...(uiDir ? { uiDir } : {}),
    printLink: args['print-link'] === true,
    devRunnerConnect,
    port,
    token,
    tokenGenerated,
    tokenGiven,
    recovery: rawRecovery,
    ...(databaseUrl ? { databaseUrl } : {}),
    policy: resolvePolicy(...layers),
    policySources: sources,
    corsOrigins: [
      ...(args.cors ?? []),
      ...(env['KRAMA_CORS_ORIGINS']
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean) ?? []),
    ],
    bodyLimit: 1024 * 1024, // contract 6.7: 1 MiB for JSON
  };
}
