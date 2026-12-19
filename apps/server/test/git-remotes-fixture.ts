/**
 * Real git remotes on this machine, for the git home and the installed sources to talk to over real transports, with no
 * account anywhere:
 *
 * - an https remote: `git http-backend` behind a small Node https server that requires a credential and answers 401 to
 *   a missing or wrong one, the way a git host does (a self-signed certificate made with openssl, trusted through
 *   `GIT_SSL_CAINFO`);
 * - an ssh remote: a throwaway `sshd` on a free port of 127.0.0.1, its own host key, one authorised key, and a forced
 *   command that serves `git-upload-pack` and `git-receive-pack` from one directory and nothing else.
 *
 * Either is skipped, with the reason, where the tools are not there (`openssl`, `sshd`, `ssh-keygen`).
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { Socket, createServer as createNetServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

const isWindows = process.platform === 'win32';

const run = (bin: string, args: string[], o: { cwd?: string } = {}): string =>
  execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...o });

/** A directory for one fixture, without spaces (an ssh command line is split on them). */
export const fixtureDir = (prefix: string): string =>
  mkdtempSync(join(tmpdir(), `krama-${prefix}-`));

/** Where Git for Windows keeps its own tools (`openssl`, `ssh-keygen`), found from git's exec path. */
function gitTool(name: string): string | undefined {
  try {
    run(name, ['-h']);
    return name;
  } catch (e) {
    // Present but unhappy with `-h` is still present.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return name;
  }
  if (!isWindows) return undefined;
  try {
    const exec = run('git', ['--exec-path']).trim(); // .../mingw64/libexec/git-core
    const root = dirname(dirname(dirname(exec)));
    for (const at of [
      join(root, 'mingw64', 'bin', `${name}.exe`),
      join(root, 'usr', 'bin', `${name}.exe`),
    ])
      if (existsSync(at)) return at;
  } catch {
    /* no git */
  }
  return undefined;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

/** A bare repository under `root`, named `name.git`. */
export function bareRepo(root: string, name: string): string {
  const path = join(root, `${name}.git`);
  mkdirSync(path, { recursive: true });
  run('git', ['init', '-q', '--bare', '-b', 'main', path]);
  return path;
}

/** Only this user may read a private key: ssh and sshd refuse one that others can. */
function ownerOnly(file: string): void {
  if (isWindows) run('icacls', [file, '/inheritance:r', '/grant:r', `${userInfo().username}:F`]);
  else run('chmod', ['600', file]);
}

// ---- https ------------------------------------------------------------------------------------------------------------

export interface HttpsRemote {
  /** `https://127.0.0.1:<port>/<name>.git` */
  url(name: string): string;
  /** Where the bare repositories are. */
  root: string;
  /** The certificate to trust (`GIT_SSL_CAINFO`). */
  ca: string;
  /** Every request, with the Authorization header it carried (to check what a client sends, and that it is redacted). */
  requests: { method: string; path: string; auth?: string; status: number }[];
  /** Wait this long before answering every request (a slow remote). */
  delayMs: number;
  /** Wait this long before answering one request, by its path and query (one step of a fetch or a push). */
  delayFor?: (path: string, query: string) => number;
  /** Run once, before the next push is handed to git: someone else pushes first. */
  beforeReceive?: () => void;
  /** Answer every request with a redirect to this base address instead (a host that moved). */
  redirectTo?: string;
  close(): Promise<void>;
}

/** Who a request is, from its Authorization header; `undefined` is a 401. */
export type Authorise = (header: string | undefined) => string | undefined;

/** `Basic <user:password>` as the two, or nothing. */
export function basic(header: string | undefined): { user: string; password: string } | undefined {
  const m = /^Basic\s+(\S+)$/i.exec(header ?? '');
  if (!m) return undefined;
  const text = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  return colon < 0 ? undefined : { user: text.slice(0, colon), password: text.slice(colon + 1) };
}

let cert: { key: string; cert: string; file: string } | undefined | null;
/** A self-signed certificate for 127.0.0.1, made once; `null` when openssl is not there. */
export function testCertificate(): { key: string; cert: string; file: string } | null {
  if (cert !== undefined) return cert;
  const openssl = gitTool('openssl');
  if (!openssl) return (cert = null);
  const dir = fixtureDir('tls');
  try {
    run(openssl, [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
      '-days',
      '2',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ]);
  } catch {
    return (cert = null);
  }
  cert = {
    key: readFileSync(join(dir, 'key.pem'), 'utf8'),
    cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
    file: join(dir, 'cert.pem'),
  };
  return cert;
}

/** An https git remote that requires a credential, serving the bare repositories under `root`. */
export async function startHttpsRemote(root: string, authorise: Authorise): Promise<HttpsRemote> {
  const tls = testCertificate();
  if (!tls) throw new Error('openssl is not available to make a certificate');
  const emptyConfig = join(fixtureDir('httpcfg'), 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  const remote: HttpsRemote = {
    root,
    ca: tls.file,
    requests: [],
    delayMs: 0,
    url: (name) => `https://127.0.0.1:${port}/${name}.git`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  const server: Server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'https://127.0.0.1');
      const auth = req.headers.authorization;
      const record = (status: number) =>
        remote.requests.push({
          method: req.method ?? 'GET',
          path: u.pathname,
          ...(auth ? { auth } : {}),
          status,
        });
      const delay = remote.delayMs + (remote.delayFor?.(u.pathname, u.search) ?? 0);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (remote.redirectTo) {
        record(302);
        res.writeHead(302, { Location: `${remote.redirectTo}${u.pathname}${u.search}` });
        return res.end();
      }
      const user = authorise(auth);
      if (!user) {
        record(401);
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="krama-test"' });
        return res.end('Authentication required\n');
      }
      if (u.pathname.endsWith('/git-receive-pack') && remote.beforeReceive) {
        const hook = remote.beforeReceive;
        delete remote.beforeReceive;
        hook();
      }
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          GIT_CONFIG_GLOBAL: emptyConfig,
          GIT_CONFIG_NOSYSTEM: '1',
          PATH_INFO: decodeURIComponent(u.pathname),
          REQUEST_METHOD: req.method ?? 'GET',
          QUERY_STRING: u.search.replace(/^\?/, ''),
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          ...(req.headers['content-length']
            ? { CONTENT_LENGTH: req.headers['content-length'] }
            : {}),
          ...(req.headers['content-encoding']
            ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) }
            : {}),
          ...(req.headers['git-protocol']
            ? { GIT_PROTOCOL: String(req.headers['git-protocol']) }
            : {}),
          REMOTE_USER: user,
          REMOTE_ADDR: '127.0.0.1',
        },
        windowsHide: true,
      });
      req.pipe(cgi.stdin);
      const out: Buffer[] = [];
      cgi.stdout.on('data', (b: Buffer) => out.push(b));
      cgi.stderr.resume();
      cgi.on('close', () => {
        const all = Buffer.concat(out);
        const end = all.indexOf('\r\n\r\n');
        const head = end < 0 ? '' : all.subarray(0, end).toString('latin1');
        const body = end < 0 ? all : all.subarray(end + 4);
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head.split('\r\n')) {
          const i = line.indexOf(':');
          if (i < 0) continue;
          const k = line.slice(0, i).trim();
          const v = line.slice(i + 1).trim();
          if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0]) || 200;
          else headers[k] = v;
        }
        record(status);
        res.writeHead(status, headers);
        res.end(body);
      });
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return remote;
}

// ---- ssh --------------------------------------------------------------------------------------------------------------

export interface SshRemote {
  /** `ssh://<user>@127.0.0.1:<port>/<name>.git` */
  url(name: string): string;
  root: string;
  /** An ssh command with the client key and a known_hosts file that has (or, with `known: false`, lacks) the host's key. */
  sshCommand(o?: { known?: boolean }): string;
  /** A private key whose public half sshd does not accept. */
  strangerKey: string;
  close(): Promise<void>;
}

/** Why there can be no ssh remote here, or nothing when there can. */
export function sshUnavailable(): string | undefined {
  if (!sshdPath()) return 'no sshd on this machine';
  if (!gitTool('ssh-keygen')) return 'no ssh-keygen on this machine';
  return undefined;
}

function sshdPath(): string | undefined {
  const at = isWindows
    ? [join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'OpenSSH', 'sshd.exe')]
    : ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'];
  return at.find((p) => existsSync(p));
}

const fwd = (p: string) => p.replace(/\\/g, '/');

/**
 * A throwaway sshd as this user (it can let in no one else). Its forced command takes `git-upload-pack '<name>.git'` or
 * `git-receive-pack '<name>.git'` and runs git on `<root>/<name>.git`; any other command is refused.
 */
export async function startSshRemote(root: string): Promise<SshRemote> {
  const sshd = sshdPath();
  const keygen = gitTool('ssh-keygen');
  if (!sshd || !keygen) throw new Error(sshUnavailable());
  const dir = fixtureDir('sshd');
  const key = (name: string) => {
    run(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(dir, name)]);
    ownerOnly(join(dir, name));
    return join(dir, name);
  };
  const hostKey = key('host_key');
  const userKey = key('user_key');
  const strangerKey = key('stranger_key');
  writeFileSync(join(dir, 'authorized_keys'), readFileSync(`${userKey}.pub`));
  ownerOnly(join(dir, 'authorized_keys'));
  const shell = join(dir, 'git-shell.mjs');
  writeFileSync(
    shell,
    `import { spawn } from 'node:child_process';
import { join } from 'node:path';
const cmd = process.env.SSH_ORIGINAL_COMMAND ?? '';
const m = /^(git-upload-pack|git-receive-pack) '?\\/?([A-Za-z0-9._-]+\\.git)'?$/.exec(cmd);
if (!m) { process.stderr.write('refused: ' + cmd + '\\n'); process.exit(1); }
const child = spawn('git', [m[1].slice(4), join(process.argv[2], m[2])], { stdio: 'inherit' });
child.on('exit', (c) => process.exit(c ?? 1));
`,
  );
  const port = await freePort();
  const config = join(dir, 'sshd_config');
  writeFileSync(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${fwd(hostKey)}`,
      `AuthorizedKeysFile ${fwd(join(dir, 'authorized_keys'))}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes',
      'StrictModes no',
      `PidFile ${fwd(join(dir, 'sshd.pid'))}`,
      ...(isWindows ? [] : ['UsePAM no']),
      // sshd runs this in the user's shell, which on a CI host may not have node on its PATH: name the one running us.
      `ForceCommand ${isWindows ? 'node' : `'${process.execPath}'`} ${fwd(shell)} ${fwd(root)}`,
      '',
    ].join('\n'),
  );
  const knownHosts = join(dir, 'known_hosts');
  writeFileSync(
    knownHosts,
    `[127.0.0.1]:${port} ${readFileSync(`${hostKey}.pub`, 'utf8').split(' ').slice(0, 2).join(' ')}\n`,
  );
  writeFileSync(join(dir, 'no_known_hosts'), '');
  const child: ChildProcess = spawn(sshd, ['-D', '-e', '-f', config], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let said = '';
  child.stderr?.on('data', (b: Buffer) => (said += b.toString()));
  // Up when it accepts a connection.
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`sshd did not start: ${said}`);
    const up = await new Promise<boolean>((resolve) => {
      const s = new Socket();
      s.once('connect', () => (s.destroy(), resolve(true)));
      s.once('error', () => resolve(false));
      s.connect(port, '127.0.0.1');
    });
    if (up) break;
    if (Date.now() - started > 15_000) {
      child.kill();
      throw new Error(`sshd did not start: ${said}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const user = userInfo().username;
  return {
    root,
    url: (name) => `ssh://${user}@127.0.0.1:${port}/${name}.git`,
    strangerKey,
    sshCommand: (o = {}) =>
      [
        'ssh',
        '-i',
        fwd(userKey),
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        `UserKnownHostsFile=${fwd(o.known === false ? join(dir, 'no_known_hosts') : knownHosts)}`,
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'BatchMode=yes',
        '-o',
        'LogLevel=ERROR',
      ].join(' '),
    close: async () => {
      child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        setTimeout(resolve, 3000);
      });
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

/** Runs git and gives its output, for setting up and checking a remote (not the code under test). */
export function gitOut(
  args: string[],
  o: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      'git',
      args,
      { cwd: o.cwd, env: { ...process.env, ...o.env }, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) =>
        err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout),
    ),
  );
}
