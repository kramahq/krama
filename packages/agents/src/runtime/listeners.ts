import { execFile } from 'node:child_process';

/** A process that is listening on a TCP port. */
export interface Listener {
  pid: number;
  /** Local address it is bound to, without the port. */
  address: string;
  commandLine: string;
}

export interface ListenerOps {
  /** Processes listening on `port`. Never throws: an OS lookup that fails reports nothing. */
  listeners(port: number): Promise<Listener[]>;
}

const run = (file: string, args: string[], timeout: number) =>
  new Promise<string>((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, out) =>
      resolve(err ? '' : String(out)),
    );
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

async function windowsListeners(port: number): Promise<Listener[]> {
  // One PowerShell call: who listens, and what command line they were started with.
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    `$r=@(Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object {` +
    "$c=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$_.OwningProcess)).CommandLine;" +
    '[pscustomobject]@{pid=[int]$_.OwningProcess;address=[string]$_.LocalAddress;commandLine=[string]$c}});' +
    'ConvertTo-Json -InputObject $r -Compress';
  const out = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    20_000,
  );
  try {
    const v = JSON.parse(out) as Listener | Listener[];
    return (Array.isArray(v) ? v : [v]).filter((l) => l && l.pid > 0);
  } catch {
    return [];
  }
}

async function posixListeners(port: number): Promise<Listener[]> {
  // lsof is on macOS and most Linux installs; without it nothing is found and the pid path stays in charge.
  const out = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], 10_000);
  const result: Listener[] = [];
  for (const f of parseLsof(out)) {
    const args = (await run('ps', ['-o', 'args=', '-p', String(f.pid)], 5000)).trim();
    if (args) result.push({ pid: f.pid, address: f.address, commandLine: args });
  }
  return result;
}

export const defaultListenerOps: ListenerOps = {
  listeners: async (port) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
    return process.platform === 'win32' ? windowsListeners(port) : posixListeners(port);
  },
};
