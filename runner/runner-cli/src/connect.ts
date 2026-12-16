import { parseArgs } from 'node:util';
import {
  attachWithBrowser,
  attachWithDevice,
  attachWithEnrolment,
  checkIssuer,
  OAuthError,
  type RunnerIdentity,
} from '@kramahq/runner-identity';
import type { Host } from './host.js';
import { createLoginItem } from './login/index.js';
import { files } from './paths.js';
import { proxiedFetch } from './net.js';
import { createPrinter, type Printer } from './output.js';
import { LocalTrust, PolicyFileError } from '@kramahq/runner-core';
import { uploadNotice, uploadNoticeText } from '@kramahq/runner-protocol';
import { askPolicy } from './questions.js';
import { toAnswers, toPolicy } from './policy-answers.js';
import { looksStale, CLOCK_HINT } from './problems.js';
import { readSettings, writeSettings } from './settings.js';
import { EXIT_FAILED, EXIT_USAGE } from './exit.js';

export const CONNECT_USAGE = `krama runner connect [--server <address>] [options]

Attaches this computer to a Krama server so its agents can run here, and starts the runner whenever you sign in.
You sign in with your browser; nothing secret is typed or shown in the terminal.

  --server <address>   Your Krama server, for example https://krama.example.com
  --name <text>        The name this computer has in Krama (default: the computer's name)
  --device             Sign in on another device with a code, for a computer with no browser
  --enroll <token>     Attach an unattended computer with a one-time token from an administrator
                       (or set KRAMA_ENROLL, so the token stays out of the process list)
  --org <id>           The organisation to join, if you belong to several
  --yes                Do not ask questions: use the defaults and the options below
  --no-start           Attach, but do not start the runner or set it to start when you sign in
  --force              Attach again, replacing this computer's current attachment
  --verbose            Show the details an administrator needs

Answers to the questions, to skip them:
  --allow-unattended | --no-allow-unattended    take runs when nobody is at the computer
  --folder <path>                               a folder agents may work in (repeat for several)
  --keep-awake | --no-keep-awake                keep the computer awake during a run

Behind a company proxy or CA:
  --proxy <url>        an http:// or https:// proxy (or HTTPS_PROXY in the environment)
  --ca-file <file>     extra certificate authorities (PEM)
`;

const osName = (p: NodeJS.Platform): 'windows' | 'macos' | 'linux' =>
  p === 'win32' ? 'windows' : p === 'darwin' ? 'macos' : 'linux';

/** A server address as people write it: `krama.example.com` means `https://krama.example.com`. */
export function normaliseServer(raw: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  const u = new URL(withScheme);
  checkIssuer(u.origin + u.pathname.replace(/\/+$/, ''));
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

export async function connectCommand(argv: readonly string[], host: Host): Promise<number> {
  let v;
  try {
    v = parseArgs({
      args: [...argv],
      strict: true,
      allowNegative: true,
      options: {
        server: { type: 'string' },
        name: { type: 'string' },
        device: { type: 'boolean' },
        enroll: { type: 'string' },
        org: { type: 'string' },
        yes: { type: 'boolean', short: 'y' },
        start: { type: 'boolean' },
        force: { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        'allow-unattended': { type: 'boolean' },
        folder: { type: 'string', multiple: true },
        'keep-awake': { type: 'boolean' },
        proxy: { type: 'string' },
        'ca-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (e) {
    host.err(`${(e as Error).message}\n\n${CONNECT_USAGE}`);
    return EXIT_USAGE;
  }
  if (v.help) {
    host.out(CONNECT_USAGE);
    return 0;
  }
  const p = createPrinter(host, v.verbose === true);
  const paths = files(host.dirs);
  const settings = await readSettings(paths.settings);
  let trust: LocalTrust;
  try {
    trust = LocalTrust.open(host.dirs.config);
  } catch (e) {
    if (e instanceof PolicyFileError) {
      p.problem(e.message);
      return EXIT_FAILED;
    }
    throw e;
  }

  const rawServer = v.server ?? host.env['KRAMA_SERVER']?.trim() ?? settings?.server;
  if (!rawServer) {
    p.problem(
      'Say which Krama server to attach to, for example: krama runner connect --server https://krama.example.com',
    );
    return EXIT_USAGE;
  }
  let issuer: string;
  try {
    issuer = normaliseServer(rawServer);
  } catch (e) {
    p.problem(`That server address does not look right: ${(e as Error).message}`);
    return EXIT_USAGE;
  }
  const enrolmentToken = v.enroll ?? host.env['KRAMA_ENROLL']?.trim();

  const keyStore = host.keyStore((why) => {
    p.say(
      'Note: this system has no protected store for the key, so it is kept in a file only you can read.',
    );
    p.detail(`Reason: ${why}`);
  });
  const existing = await keyStore.load().catch(() => undefined);
  if (existing && !v.force) {
    p.say(`This computer is already attached to Krama as "${existing.name}".`);
    p.say('To attach it again (for example to another server), add --force.');
    p.say('To see how it is doing: krama runner status');
    return 0;
  }

  const proxy = v.proxy;
  const caFile = v['ca-file'];
  const fetchOverride =
    host.fetch ?? proxiedFetch({ target: new URL(issuer), env: host.env, proxy, caFile });
  const machineName = (v.name ?? host.hostname).slice(0, 64);
  const base = {
    issuer,
    machineName,
    keyStore,
    os: osName(host.platform),
    version: host.version,
    ...(v.org ? { org: v.org } : {}),
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  };

  // Before anything is attached, what this computer will upload and what it never will, in the words of the approval page.
  p.say();
  for (const line of uploadNoticeText(
    uploadNotice({ maxFileBytes: trust.readPolicy().policy.uploads.maxFileBytes }),
  ))
    p.say(line);
  p.say();
  p.detail(`Server: ${issuer}`);
  p.detail(`Machine name: ${machineName}`);
  let identity: RunnerIdentity;
  try {
    if (enrolmentToken) {
      p.say('Attaching this computer with the enrolment token...');
      identity = await attachWithEnrolment({ ...base, enrolmentToken });
    } else if (v.device || !host.hasDisplay()) {
      if (!v.device) p.say('No screen was found here, so you will sign in on another device.');
      identity = await attachWithDevice({
        ...base,
        sleep: (ms) => host.sleep(ms),
        onUserCode: (c) => {
          p.say();
          p.say('To attach this computer, open this address on any device where you can sign in:');
          p.say(`  ${c.verificationUri}`);
          p.say(`and enter this code:  ${c.userCode}`);
          if (c.verificationUriComplete) p.detail(`Direct address: ${c.verificationUriComplete}`);
          p.say(`The code works for ${Math.round(c.expiresInSeconds / 60)} minutes. Waiting...`);
        },
      });
    } else {
      identity = await attachWithBrowser({
        ...base,
        openUrl: async (url) => {
          p.say('Opening your browser so you can sign in and approve this computer.');
          p.say('If it does not open, go to this address:');
          p.say(`  ${url}`);
          await host.openUrl(url).catch(() => {
            p.say('The browser could not be opened from here: open the address above yourself.');
          });
          p.say('Waiting for you to approve it (up to 5 minutes)...');
        },
      });
    }
  } catch (e) {
    return reportAttachFailure(e, p, issuer);
  }

  await writeSettings(paths.settings, {
    version: 1,
    server: issuer,
    ...(caFile ? { caFile } : {}),
    ...(proxy ? { proxy } : {}),
  });
  p.say(`Attached as "${identity.name}".`);
  p.detail(`Runner ${identity.clientId} in organisation ${identity.orgId}`);
  p.detail(
    `Device key ${identity.key.alg} ${identity.key.thumbprint}, kept in: ${keyStore.where ?? 'unknown'}`,
  );

  // The questions, then the policy they make: written before the runner starts, so it never runs without one.
  const policy = await askPolicy(
    host,
    p,
    {
      allowUnattended: v['allow-unattended'],
      folders: v.folder,
      keepAwake: v['keep-awake'],
      yes: v.yes,
    },
    toAnswers(trust.readPolicy().policy, host.home),
  );
  trust.writePolicy(toPolicy(trust.readPolicy().policy, policy));
  p.detail(`Local policy: ${trust.policy.path}`);

  if (v.start === false) {
    p.say();
    p.say('Done. The runner is not started. Start it with: krama runner start');
    return 0;
  }
  const item = createLoginItem({
    platform: host.platform,
    run: host.run,
    home: host.home,
    ...(host.uid !== undefined ? { uid: host.uid } : {}),
    user: host.user,
    spawnDetached: (c, a) => host.spawnDetached(c, a),
  });
  try {
    const { notes } = await item.install({
      command: [...host.program(), 'runner', 'start'],
      logFile: paths.log,
    });
    p.say();
    p.say('Done. The runner is running, and it will start by itself whenever you sign in.');
    for (const n of notes) p.say(`Note: ${n}`);
    p.detail(`Start at login: ${item.description} at ${item.location}`);
  } catch (e) {
    p.say();
    p.say(`Attached, but the runner could not be set to start at login: ${(e as Error).message}`);
    p.say('Start it yourself with: krama runner start');
    return EXIT_FAILED;
  }
  p.say('See how it is doing with: krama runner status');
  return 0;
}

/** What went wrong while attaching, in words a person can act on. */
function reportAttachFailure(e: unknown, p: Printer, issuer: string): number {
  const text = (e as Error).message;
  if (/not approved/i.test(text)) p.problem('The attach was not approved, so nothing was changed.');
  else if (/timed out|expired/i.test(text))
    p.problem('Nobody approved this computer in time. Run the command again when you are ready.');
  else if (looksStale(e))
    p.problem(`The server did not accept this computer's sign-in proof. ${CLOCK_HINT}`);
  else if (e instanceof OAuthError && e.status === 401)
    p.problem(
      'The server did not accept the enrolment token. It may have been used already or have expired: ask for a new one.',
    );
  else if (e instanceof OAuthError) p.problem(`The server refused: ${e.description ?? e.error}`);
  else if (
    /fetch failed|ENOTFOUND|ECONNREFUSED|certificate/i.test(
      `${text} ${String((e as Error).cause ?? '')}`,
    )
  )
    p.problem(
      `Could not reach ${issuer}. Check the address and your network${/certificate/i.test(`${(e as Error).cause}`) ? ", or give this computer your organisation's CA with --ca-file" : ''}.`,
    );
  else p.problem(`Could not attach: ${text}`);
  if (p.verbose && e instanceof Error) p.detail(`Details: ${e.stack ?? e.message}`);
  return EXIT_FAILED;
}
