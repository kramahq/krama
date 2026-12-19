import { execFile } from 'node:child_process';

/** A process that is listening on a TCP port. */
export interface Listener {
  pid: number;
  /** Local address it is bound to, without the port. */
  address: string;
  commandLine: string;
}

/** A process id found listening on a port, with the address it is bound to. No command line: that is the slow part. */
export interface PortOwner {
  pid: number;
  address: string;
}

export interface ListenerOps {
  /** Who listens on `port`, from netstat or lsof alone (fast, no process-detail query). Never throws. */
  owners(port: number): Promise<PortOwner[]>;
  /** Processes listening on `port`. Never throws: an OS lookup that fails reports nothing. */
  listeners(port: number): Promise<Listener[]>;
}

/** `KRAMA_DEBUG_LISTENERS=1` writes how long each OS lookup took and what it returned, to find a slow machine (#77). */
const debug = () => process.env['KRAMA_DEBUG_LISTENERS'] === '1';

const run = (file: string, args: string[], timeout: number) =>
  new Promise<string>((resolve) => {
    const started = Date.now();
    const child = execFile(
      file,
      args,
      { timeout, windowsHide: true, maxBuffer: 1 << 20 },
      (err, out) => {
        if (debug())
          process.stderr.write(
            `[listeners] ${file} ${Date.now() - started} ms${err ? ` failed: ${err.message}` : ''}: ${String(out).slice(0, 300).replace(/\s+/g, ' ')}\n`,
          );
        resolve(err ? '' : String(out));
      },
    );
    // PowerShell waits on an open input stream before it runs its command; give it an end.
    child.stdin?.end();
  });

/** True for 127.0.0.0/8, ::1 and their IPv4-mapped forms. A wildcard bind is not loopback-only. */
export function isLoopback(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, '').toLowerCase();
  return a === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(a);
}

/** Normalises a path for comparing against a command line (case and slash direction on Windows). */
const norm = (s: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s;

/** Does a command line carry this config path? Both the port and this must match before anything is killed. */
export function commandLineHasConfig(
  commandLine: string,
  configPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !!configPath && norm(commandLine, platform).includes(norm(configPath, platform));
}

/** Parses `lsof -Fpn` output: `p<pid>` lines each followed by `n<address>:<port>` lines. */
export function parseLsof(out: string): { pid: number; address: string }[] {
  const found: { pid: number; address: string }[] = [];
  let pid = 0;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) {
      const name = line.slice(1);
      found.push({ pid, address: name.slice(0, name.lastIndexOf(':')) });
    }
  }
  return found;
}

/** Parses `netstat -ano -p TCP` output: the listeners on `port`, with the address they are bound to. */
export function parseNetstat(out: string, port: number): { pid: number; address: string }[] {
  const found: { pid: number; address: string }[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (m && Number(m[2]) === port && Number(m[3]) > 0)
      found.push({ pid: Number(m[3]), address: m[1]!.replace(/^\[|\]$/g, '') });
  }
  return found;
}

async function windowsOwners(port: number): Promise<PortOwner[]> {
  const ipv4 = parseNetstat(await run('netstat.exe', ['-ano', '-p', 'TCP'], 30_000), port);
  const ipv6 = parseNetstat(await run('netstat.exe', ['-ano', '-p', 'TCPv6'], 30_000), port);
  return [...ipv4, ...ipv6];
}

async function windowsListeners(port: number): Promise<Listener[]> {
  // netstat is quick and always there. PowerShell is asked only for the command lines of the pids found,
  // which keeps the slow part small; a loaded machine still gets a minute before the lookup gives up.
  const found = await windowsOwners(port);
  if (found.length === 0) return [];
  const filter = [...new Set(found.map((f) => f.pid))]
    .map((pid) => `ProcessId=${pid}`)
    .join(' OR ');
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    `$r=@(Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object {` +
    '[pscustomobject]@{pid=[int]$_.ProcessId;commandLine=[string]$_.CommandLine}});' +
    'ConvertTo-Json -InputObject $r -Compress';
  const out = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-InputFormat',
      'None',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ],
    60_000,
  );
  let lines: { pid: number; commandLine: string }[];
  try {
    const v = JSON.parse(out) as { pid: number; commandLine: string }[];
    lines = Array.isArray(v) ? v : [v];
  } catch {
    return [];
  }
  const byPid = new Map(lines.filter(Boolean).map((l) => [l.pid, l.commandLine ?? '']));
  return found
    .filter((f) => byPid.has(f.pid))
    .map((f) => ({ pid: f.pid, address: f.address, commandLine: byPid.get(f.pid)! }));
}
async function posixOwners(port: number): Promise<PortOwner[]> {
  // lsof is on macOS and most Linux installs; without it nothing is found and the pid path stays in charge.
  const out = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], 10_000);
  return parseLsof(out);
}

async function posixListeners(port: number): Promise<Listener[]> {
  const result: Listener[] = [];
  for (const f of await posixOwners(port)) {
    const args = (await run('ps', ['-o', 'args=', '-p', String(f.pid)], 5000)).trim();
    if (args) result.push({ pid: f.pid, address: f.address, commandLine: args });
  }
  return result;
}

export const defaultListenerOps: ListenerOps = {
  owners: async (port) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
    return process.platform === 'win32' ? windowsOwners(port) : posixOwners(port);
  },
  listeners: async (port) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
    return process.platform === 'win32' ? windowsListeners(port) : posixListeners(port);
  },
};
