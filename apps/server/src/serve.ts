import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ORG_LOCAL } from '@kramahq/contract';
import { openObjectStorage } from '@kramahq/object-store';
import type { FastifyInstance } from 'fastify';
import { buildApi, packageVersion } from './api/app.js';
import { hasUi } from './api/ui.js';
import { isLoopback, loadConfig, type ConfigInput, type ServerConfig } from './api/config.js';
import { createKrama, type Krama, type KramaOptions } from './compose.js';

export interface RunningServer {
  url: string;
  /** Whether the built web app is being served at `/`. */
  uiServed: boolean;
  config: ServerConfig;
  krama: Krama;
  app: FastifyInstance;
  /** Stops accepting requests, then agents and the database. Safe to call twice. */
  close(): Promise<void>;
}

export interface ServeInput extends ConfigInput {
  /** What the caller supplies besides the command line: packs built in, definitions, and the pieces tests replace. */
  krama?: Partial<
    Pick<
      KramaOptions,
      | 'packs'
      | 'definitions'
      | 'backends'
      | 'resolveCommand'
      | 'tickMs'
      | 'clock'
      | 'subAgents'
      | 'engineVersion'
    >
  >;
  /** Told about problems that do not stop the server (a pack that will not load, a failed job). Default: one line on stderr. */
  onError?: (e: unknown, where: string) => void;
  /**
   * Get the agents of installed packs ready in the background, at start and when a pack is installed, so the first run
   * does not wait for a download. Only for a person's own install: ignored when the server listens beyond loopback, has
   * hosted sandboxes or is one of several, because its runs may never start an agent on this machine. Default no.
   */
  prefetchAgents?: boolean;
  /** Told what a person may like to know (an agent is being installed). Default: one line on stderr. */
  onNotice?: (line: string) => void;
}

const MAX_LINE = 400;

/** One clear line per problem. Only the message is written, never the error's other fields. */
const toStderr = (e: unknown, where: string): void => {
  const text = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim();
  process.stderr.write(`krama: ${where}: ${text.slice(0, MAX_LINE)}\n`);
};

/**
 * Composes Krama, puts the HTTP API in front of it and starts listening. The packs it can run are those installed under
 * `<home>`, those given with `--pack <dir>` (or `KRAMA_PACKS`), and any the caller passes in. A pack that does not load is
 * reported and left out; it does not stop the server.
 */
export async function serve(input: ServeInput = {}): Promise<RunningServer> {
  const config = loadConfig(input);
  const onError = input.onError ?? toStderr;
  const krama = await createKrama({
    // The version packs check their `engine` range against is the one this server reports.
    engineVersion: packageVersion(),
    // An external secret manager on loopback is reachable only when the server itself runs on loopback.
    // An operator's proxy and private-network allow-list for it, when set (docs/integrations-egress.md).
    externalSecrets: {
      allowLoopback: isLoopback(config.host),
      proxy: config.policy.integrations.proxy,
      privateNetwork: config.policy.integrations.privateNetwork.secrets,
    },
    ...input.krama,
    // The agents this machine runs need nothing installed by hand: their wrappers are put here when they are needed.
    wrappersDir: join(config.home, 'wrappers'),
    onNotice: input.onNotice ?? ((line) => process.stderr.write(`krama: ${line}\n`)),
    onError,
    home: config.home,
    ...(config.databaseUrl ? { databaseUrl: config.databaseUrl } : {}),
    packs: input.krama?.packs ?? [],
    // Loaded by `createKrama` itself: it recovers interrupted runs, and a run of one of these packs needs its pack for that.
    packDirs: config.packs,
    definitions: input.krama?.definitions ?? [],
    policy: config.policy.engine,
    // Where the reviewed agents and the built-in packs come from: the release's pin unless the operator set another.
    ...(config.policy.officialSource ? { officialSource: config.policy.officialSource } : {}),
    recovery: config.recovery,
    // How agents Krama did not start are reached; the secrets they name are resolved when Krama is composed.
    ...(config.policy.externalAgents ? { externalAgents: config.policy.externalAgents } : {}),
    ...(config.policy.externalHosts ? { externalHosts: config.policy.externalHosts } : {}),
    attachments: config.attachments,
    ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
    ...(config.devRunnerConnect ? { preferClientRunner: true } : {}),
    ...(config.identityKey ? { identityKey: config.identityKey } : {}),
    ...(config.identityKeyPrevious ? { identityKeyPrevious: config.identityKeyPrevious } : {}),
    ...(config.hosted ? { hosted: config.hosted } : {}),
    ...(config.objectStore ? { objectStorage: await openObjectStorage(config.objectStore) } : {}),
    ...(config.replicas
      ? {
          replicas: {
            // A new process is a new replica, even in a pod that restarted: its id says so.
            id: `${config.replicas.name}-${randomBytes(3).toString('hex')}`,
            ...(config.replicas.leaseMs ? { leaseMs: config.replicas.leaseMs } : {}),
            ...(config.replicas.heartbeatMs ? { heartbeatMs: config.replicas.heartbeatMs } : {}),
          },
        }
      : {}),
  });
  let app: FastifyInstance | undefined;
  try {
    // Installed packs are read lazily; this is where one that no longer loads is first noticed.
    for (const p of await krama.packs.problems())
      onError(new Error(`${p.id} is installed but does not load: ${p.message}`), 'pack');
    const prefetch =
      input.prefetchAgents && isLoopback(config.host) && !config.hosted && !config.replicas;
    app = await buildApi({
      krama,
      config,
      ...(prefetch
        ? { onPackInstalled: (orgId, pack) => void krama.prefetchAgents(orgId, [pack]) }
        : {}),
    });
    const url = await app.listen({ host: config.host, port: config.port });
    let closed = false;
    const running = app;
    if (prefetch)
      void krama.packs
        .list()
        .then((packs) =>
          krama.prefetchAgents(
            ORG_LOCAL,
            packs.filter((p) => p.status !== 'available'),
          ),
        )
        .catch((e: unknown) => onError(e, 'agents'));
    return {
      url,
      uiServed: hasUi(config.uiDir),
      config,
      krama,
      app: running,
      async close() {
        if (closed) return;
        closed = true;
        await running.close();
        await krama.close();
      },
    };
  } catch (e) {
    await app?.close().catch(() => undefined);
    await krama.close();
    throw e;
  }
}
