import {
  DEFAULT_RELEASE_BASE,
  INSTALL_CONTENT_TYPE,
  renderInstallScript,
  type InstallScriptKind,
} from '@kramahq/runner-install';
import { releaseKeyLine } from '@kramahq/runner-protocol';
import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from './config.js';
import { ApiProblem } from './problems.js';

/**
 * `GET /install.sh` and `GET /install.ps1`: the one-command installers of the runner (ADR-0035), with this server's public
 * address written in. They need no sign-in (a person runs them before they have a runner) and hold no secret. The address is
 * the configured public URL, never the `Host` header of the request, so nobody can make the server hand out a script that
 * points somewhere else.
 */
export function registerInstallScripts(
  app: FastifyInstance,
  config: Pick<ServerConfig, 'publicUrl' | 'runnerReleaseUrl'>,
): void {
  for (const kind of ['sh', 'ps1'] as const satisfies InstallScriptKind[])
    app.get(`/install.${kind}`, async (_req, reply) => {
      if (!config.publicUrl)
        throw new ApiProblem(
          'not_found',
          'The runner installer needs this server to know its public URL (--public-url or KRAMA_PUBLIC_URL)',
        );
      const script = renderInstallScript(kind, {
        server: config.publicUrl,
        releaseBase: config.runnerReleaseUrl ?? DEFAULT_RELEASE_BASE,
        // The public key of the release pipeline, so the script checks what it downloads. Nothing a server can change at run time.
        ...(releaseKeyLine() ? { releaseKey: releaseKeyLine()! } : {}),
      });
      return reply
        .header('content-type', INSTALL_CONTENT_TYPE[kind])
        .header('cache-control', 'no-cache')
        .header('x-content-type-options', 'nosniff')
        .send(script);
    });
}
