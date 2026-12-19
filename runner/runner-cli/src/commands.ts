import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalTrust, PolicyFileError, describePending, normalizeCode } from '@kramahq/runner-core';
import { EXIT_ATTACH_AGAIN, EXIT_FAILED, EXIT_USAGE } from './exit.js';
import type { Host } from './host.js';
import { createLoginItem, type LoginItem } from './login/index.js';
import { createPrinter, table, type Printer } from './output.js';
import { files } from './paths.js';
import { runRunner } from './runner-run.js';
import { readSettings } from './settings.js';
import { readState } from './state.js';
import { supervise } from './supervisor.js';

const loginItem = (host: Host): LoginItem =>
  createLoginItem({
    platform: host.platform,
    run: host.run,
    home: host.home,
    ...(host.uid !== undefined ? { uid: host.uid } : {}),
    user: host.user,
    spawnDetached: (c, a) => host.spawnDetached(c, a),
  });

function parse<
  T extends Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }>,
>(argv: readonly string[], options: T, host: Host, usage: string) {
  try {
    return parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: {
        ...options,
        verbose: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    host.err(`${(e as Error).message}\n\n${usage}`);
    return undefined;
  }
}

const NET_OPTIONS = { proxy: { type: 'string' }, 'ca-file': { type: 'string' } } as const;

// ---- run, start ----------------------------------------------------------------------------------------------------

const RUN_USAGE = `krama runner start [--verbose]

Runs the runner in this terminal and keeps it running: if it stops unexpectedly it is started again.
It is what starts when you sign in. Press Ctrl+C to stop it.

  krama runner run     the same without the restarting (for testing)
`;

export async function runCommand(
  argv: readonly string[],
  host: Host,
  supervised: boolean,
): Promise<number> {
  const a = parse(argv, NET_OPTIONS, host, RUN_USAGE);
  if (!a) return EXIT_USAGE;
  if (a.values.help) return (host.out(RUN_USAGE), 0);
  const p = createPrinter(host, a.values.verbose === true);
  const flags = {
    ...(a.values['ca-file'] ? { caFile: a.values['ca-file'] } : {}),
    ...(a.values.proxy ? { proxy: a.values.proxy } : {}),
  };
  if (!supervised) return runRunner(host, p, flags);

  // The supervisor starts the runner as a child process of this program and starts it again if it dies.
  const ac = new AbortController();
  const off = host.onStopSignal(() => ac.abort());
  const [cmd, ...args] = host.program();
  const childArgs = [...args, 'runner', 'run', ...argv.filter((x) => x !== '--help')];
  const logFile = host.interactive ? undefined : files(host.dirs).log;
  try {
    return await supervise({
      start: () => host.spawnChild(cmd ?? '', childArgs, logFile),
      signal: ac.signal,
      sleep: (ms, s) => host.sleep(ms, s),
      now: () => host.now().getTime(),
      log: (l) => p.say(l),
    });
  } finally {
    off();
  }
}

// ---- status --------------------------------------------------------------------------------------------------------

const STATUS_USAGE = `krama runner status [--verbose]

Says whether this computer is attached to Krama and whether the runner is running.
--verbose adds the details an administrator needs: server, session, leases, key, proxy and policy.
`;

/** Why the WebSocket fails, in a sentence for the person at the machine, by the reason the runner classified. */
const FALLBACK_WHY: Record<string, string> = {
  ws_refused:
    'something on this network refuses WebSocket connections (usually a proxy or firewall).',
  ws_timeout: 'the WebSocket connection does not complete in time (usually a firewall).',
  ws_closed:
    'the WebSocket opens and is cut soon after (usually a proxy with a short idle timeout).',
  tls_failed:
    'the connection is intercepted and its certificate is not trusted (a TLS-inspecting proxy; see --ca-file).',
  proxy_error: 'the proxy this machine uses refuses or fails the connection.',
  unknown: 'the WebSocket connection fails for a reason the runner could not tell.',
};

export async function statusCommand(argv: readonly string[], host: Host): Promise<number> {
  const a = parse(argv, {}, host, STATUS_USAGE);
  if (!a) return EXIT_USAGE;
  if (a.values.help) return (host.out(STATUS_USAGE), 0);
  const p = createPrinter(host, a.values.verbose === true);
  const paths = files(host.dirs);
  const keyStore = host.keyStore();
  let identity;
  try {
    identity = await keyStore.load();
  } catch (e) {
    p.problem(`Could not read this computer's key: ${(e as Error).message}`);
    return EXIT_FAILED;
  }
  if (!identity) {
    const s = await readSettings(paths.settings);
    p.say('This computer is not attached to a Krama server.');
    p.say(
      `Attach it with: krama runner connect --server ${s?.server ?? '<address of your Krama server>'}`,
    );
    return EXIT_ATTACH_AGAIN;
  }
  const state = await readState(paths.state);
  const alive = state !== undefined && host.isProcessAlive(state.pid);
  const item = loginItem(host);
  const atLogin = await item.installed().catch(() => false);

  p.say(`Attached as "${identity.name}" to ${new URL(identity.issuer).host}.`);
  if (!alive) p.say('The runner is not running. Start it with: krama runner start');
  else if (state.connection === 'connected') p.say('The runner is running and connected.');
  else if (state.fallback)
    p.say(
      `The runner is running and reaching Krama through the fallback: ${FALLBACK_WHY[state.fallback.reason] ?? FALLBACK_WHY['unknown']} It keeps trying the WebSocket.`,
    );
  else
    p.say(
      `The runner is running but ${state.connection === 'offline' ? 'cannot reach the server right now; it keeps trying' : 'is still connecting'}.`,
    );
  if (alive && state.lastProblem && state.connection !== 'connected')
    p.say(`Last problem: ${state.lastProblem.text}`);
  if (!atLogin)
    p.say(
      'It is not set to start when you sign in. Run "krama runner connect --force" to set that up.',
    );

  if (p.verbose) {
    const trust = openTrust(host, p);
    const policy = trust?.readPolicy();
    p.say();
    for (const l of table([
      ['Server', identity.issuer],
      ['Runner id', identity.clientId],
      ['Organisation', identity.orgId],
      ['Kind', identity.kind],
      ['Version', host.version],
      [
        'Updates',
        state?.update
          ? `${state.update.mode} on the ${state.update.channel} channel${state.update.recommended ? `; recommended ${state.update.recommended}` : ''}${state.update.minimum ? `; minimum ${state.update.minimum}` : ''}`
          : '-',
      ],
      ['Process', alive ? `pid ${state.pid}, since ${state.startedAt}` : 'not running'],
      ['Connection', alive ? state.connection : '-'],
      [
        'Fallback',
        alive && state.fallback && state.connection !== 'connected'
          ? `in use since ${state.fallback.since}: ${state.fallback.reason}, ${state.fallback.attempts} failed attempts in a row`
          : 'not in use',
      ],
      ['Session', state?.sessionId ? `${state.sessionId} (protocol ${state.protocol})` : '-'],
      [
        'Leases',
        alive && state.leases.length
          ? state.leases.map((l) => `${l.runId}: ${l.state}`).join(', ')
          : 'none',
      ],
      ['Key', `${identity.key.alg} ${identity.key.thumbprint}, made ${identity.key.createdAt}`],
      ['Key kept in', keyStore.where ?? 'unknown'],
      ['Start at login', atLogin ? `${item.description} (${item.location})` : 'no'],
      ['Proxy', state?.proxy ?? 'none'],
      ['CA file', state?.caFile ?? 'none'],
      ['Policy file', trust?.policy.path ?? '-'],
      ['Unattended runs', policy ? (policy.policy.acceptUnattended ? 'yes' : 'no') : '-'],
      ['Folders', policy?.policy.workspaceRoots?.join(', ') ?? 'anywhere'],
      [
        'Sandbox',
        policy
          ? policy.policy.allowUnsandboxed
            ? 'a server may start agents without it (allowUnsandboxed)'
            : 'agents always run sandboxed here'
          : '-',
      ],
      ['Keep awake', policy?.policy.keepAwake ?? '-'],
      ['Approved here', trust ? `${trust.listApproved().length} digests` : '-'],
      ['Log', paths.log],
    ]))
      p.say(l);
  }
  return 0;
}

// ---- pending, approve, deny ------------------------------------------------------------------------------------------

function openTrust(host: Host, p: Printer): LocalTrust | undefined {
  try {
    return LocalTrust.open(host.dirs.config);
  } catch (e) {
    if (e instanceof PolicyFileError) {
      p.problem(e.message);
      return undefined;
    }
    throw e;
  }
}

const CONSENT_USAGE = `krama runner pending
krama runner approve <code> [--yes]
krama runner deny <code>

Decide here what may run on this computer. The code is the one 'pending' shows (a digest works too).
Add --verbose to see the digest, the source and everything the agent asks for.
`;

export async function consentCommand(
  sub: 'pending' | 'approve' | 'deny',
  argv: readonly string[],
  host: Host,
): Promise<number> {
  const a = parse(argv, { yes: { type: 'boolean', short: 'y' } }, host, CONSENT_USAGE);
  if (!a) return EXIT_USAGE;
  if (a.values.help) return (host.out(CONSENT_USAGE), 0);
  const p = createPrinter(host, a.values.verbose === true);
  const trust = openTrust(host, p);
  if (!trust) return EXIT_FAILED;
  const detail = p.verbose ? 'full' : 'plain';
  if (sub === 'pending') {
    const list = trust.listPending();
    if (!list.length) p.say('Nothing is waiting for your approval.');
    p.say(list.map((x) => describePending(x, detail)).join('\n\n'));
    return 0;
  }
  const id = a.positionals[0];
  if (!id) {
    p.problem(`Say which one: krama runner ${sub} <code>`);
    return EXIT_USAGE;
  }
  const found = trust.find(id);
  if (!found) {
    p.problem(
      `Nothing is waiting under "${id}"${normalizeCode(id) ? '' : ' (a code looks like 7KQ-2PD)'}. See what is: krama runner pending`,
    );
    return EXIT_FAILED;
  }
  if (sub === 'approve') {
    // What is shown comes from this runner's own record of the request, never from the server's words at this moment.
    p.say(describePending(found, 'full'));
    if (!a.values.yes) {
      if (!host.interactive) {
        p.problem('Not approving without a terminal: add --yes to go ahead.');
        return EXIT_USAGE;
      }
      if (!(await host.prompter.confirm('Allow this to run on this computer?', false))) {
        p.say('Not approved.');
        return 1;
      }
    }
    trust.approve(id);
    p.say('Approved. It can run on this computer now.');
  } else {
    trust.deny(id);
    p.say('Refused. It will not run on this computer.');
  }
  return 0;
}

// ---- logout, uninstall -----------------------------------------------------------------------------------------------

async function stopRunning(host: Host, p: Printer): Promise<void> {
  const paths = files(host.dirs);
  const state = await readState(paths.state);
  if (state && host.isProcessAlive(state.pid)) {
    host.stopProcess(state.pid);
    p.detail(`Stopped the runner (pid ${state.pid})`);
    await host.sleep(500);
  }
}

const LOGOUT_USAGE = `krama runner logout [--yes]

Detaches this computer: stops the runner, forgets its key and stops it starting at login. Your settings and policy stay.
To remove the computer from your organisation, remove it in Krama too ("Machines").
`;

export async function logoutCommand(argv: readonly string[], host: Host): Promise<number> {
  const a = parse(argv, { yes: { type: 'boolean', short: 'y' } }, host, LOGOUT_USAGE);
  if (!a) return EXIT_USAGE;
  if (a.values.help) return (host.out(LOGOUT_USAGE), 0);
  const p = createPrinter(host, a.values.verbose === true);
  if (
    !a.values.yes &&
    host.interactive &&
    !(await host.prompter.confirm('Detach this computer from Krama?', false))
  ) {
    p.say('Nothing was changed.');
    return 0;
  }
  await stopRunning(host, p);
  await loginItem(host)
    .remove()
    .catch((e: Error) => p.detail(`Start-at-login entry: ${e.message}`));
  await host.keyStore().delete();
  p.say('This computer is detached. Its key was removed.');
  p.say('To remove it from your organisation as well, remove it in Krama ("Machines").');
  return 0;
}

const UNINSTALL_USAGE = `krama runner uninstall [--yes]

Removes the runner from this computer: stops it, removes the start-at-login entry, the key, the settings, the policy and the logs.
It asks first. The program itself stays: delete the folder it lives in when you no longer want it.
`;

export async function uninstallCommand(argv: readonly string[], host: Host): Promise<number> {
  const a = parse(argv, { yes: { type: 'boolean', short: 'y' } }, host, UNINSTALL_USAGE);
  if (!a) return EXIT_USAGE;
  if (a.values.help) return (host.out(UNINSTALL_USAGE), 0);
  const p = createPrinter(host, a.values.verbose === true);
  p.say('This will remove the Krama runner from this computer:');
  p.say('  - stop it, and stop it starting when you sign in');
  p.say("  - delete this computer's key");
  p.say(`  - delete its settings, policy and logs in ${host.dirs.config}`);
  if (!a.values.yes) {
    if (!host.interactive) {
      p.problem('Not asking without a terminal: add --yes to go ahead.');
      return EXIT_USAGE;
    }
    if (!(await host.prompter.confirm('Remove it?', false))) {
      p.say('Nothing was removed.');
      return 0;
    }
  }
  await stopRunning(host, p);
  await loginItem(host)
    .remove()
    .catch((e: Error) => p.detail(`Start-at-login entry: ${e.message}`));
  await host.keyStore().delete();
  // The versions of the program stay: the one running this command is among them, and Windows will not delete a running file.
  const { readdir, rm } = await import('node:fs/promises');
  for (const name of await readdir(host.dirs.config).catch(() => [] as string[]))
    if (name !== 'versions')
      await rm(join(host.dirs.config, name), { recursive: true, force: true });
  p.say('Removed.');
  p.say(
    `The program is still in ${host.dirs.bin} and ${join(host.dirs.config, 'versions')}; delete ${dirname(host.dirs.bin)} to finish.`,
  );
  p.say('To remove this computer from your organisation as well, remove it in Krama ("Machines").');
  return 0;
}
