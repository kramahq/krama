import { fileURLToPath } from 'node:url';
import { ConfigError, PolicyError, accessLines, serve, type RunningServer } from '@kramahq/server';
import type { Io } from '../cli.js';
import { findBuiltUi } from '../ui-dir.js';

export const SERVE_USAGE = `krama serve [server flags]

Starts the Krama server in this process and keeps it running until Ctrl-C. Every flag is passed to the server
unchanged, so the server's own flags all work:

  --home <dir>          where Krama keeps its data and the access token (default ~/.krama)
  --port <n>            port to listen on (default 4747)
  --host <h>            address to listen on (default 127.0.0.1)
  --database-url <url>  use Postgres instead of the embedded database
  --allow-remote        allow a host other than loopback
  --token <t>           use this access token instead of <home>/token
  --policy <file>       policy file (default <home>/policy.json)
  --pack <dir>          load the pack in this folder (repeatable; or KRAMA_PACKS)
  --recovery <mode>     after a crash: auto restarts interrupted runs (default), manual leaves them for a person
  --ui-dir <dir>        serve the web app from this folder (or KRAMA_UI_DIR; default: the web app this package
                        carries, else apps/ui/dist of a checkout, if built)
  --no-ui               do not serve the web app (or KRAMA_UI=0)
  --print-link          print the sign-in link, with the token, even when the output is not a terminal
  --public-url <url>    the address people and agents reach this server at (needed for sign-in with a provider)
  --runner-release-url <url>  where install.sh and install.ps1 download the runner from (https; or KRAMA_RUNNER_RELEASE_URL)
  --identity <file>     identity providers people sign in with (default <home>/identity.json, if present)
  --official-source <url|off>  where reviewed agents and official packs come from (or KRAMA_OFFICIAL_SOURCE;
                        default the kramahq/krama-packs repository); off lists no official packs
  --official-source-sha <sha>  the full commit it is pinned to (or KRAMA_OFFICIAL_SOURCE_SHA; default this release's)
  --allowed-backends a,b  --cors <origin>  --external-hosts a,b  --delegation-mode <m>  --delegation-proxy on|off
`;

/** Starts the server, prints where it is, and resolves with the exit code once it has been stopped. */
export async function serveCommand(argv: string[], io: Io): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(SERVE_USAGE);
    return 0;
  }
  let server: RunningServer;
  try {
    const defaultUiDir = 'uiDir' in io ? io.uiDir : findBuiltUi(fileURLToPath(import.meta.url));
    server = await (io.serve ?? serve)({
      argv,
      ...(io.env ? { env: io.env } : {}),
      ...(defaultUiDir ? { defaultUiDir } : {}),
      prefetchAgents: true,
      onNotice: (line) => io.out(`${line}\n`),
    });
  } catch (e) {
    if (e instanceof ConfigError || e instanceof PolicyError) {
      io.err(`${e.message}\n`);
      return 2;
    }
    io.err(`Could not start the server: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  io.out(`Krama is running at ${server.url}\n`);
  const lines = accessLines({
    url: server.url,
    host: server.config.host,
    home: server.config.home,
    token: server.config.token,
    tokenGiven: server.config.tokenGiven === true,
    uiServed: server.uiServed,
    uiOff: server.config.uiDir === undefined,
    isTTY: io.isTTY === true,
    printLink: server.config.printLink === true,
  });
  for (const l of lines) io.out(`${l}\n`);
  io.out(`Home: ${server.config.home}\n`);
  // Only the host is shown: the connection string holds a password.
  if (server.config.databaseUrl)
    io.out(`Database: Postgres at ${new URL(server.config.databaseUrl).host}\n`);
  // Names only: the identity file's credentials come from the environment and are never printed.
  if (server.config.identity?.connections.length)
    io.out(
      `Sign-in: ${server.config.identity.connections.map((c) => `${c.name} (${c.orgId})`).join(', ')}` +
        (server.config.publicUrl ? '' : ' - set --public-url to enable it') +
        '\n',
    );
  // Where the reviewed agents and the official packs come from (a fork, when the operator set one).
  const official = server.config.policy?.officialSource;
  if (official) io.out(`Official source: ${official.url}@${official.sha.slice(0, 12)}\n`);
  if (server.config.tokenGenerated)
    io.out(`A new access token was written to ${server.config.home}/token\n`);
  io.out('Press Ctrl-C to stop.\n');
  await (io.untilStopped ?? untilSignal)();
  await server.close();
  return 0;
}

/** Resolves on the first SIGINT or SIGTERM. */
function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}
