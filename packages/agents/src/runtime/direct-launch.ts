import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

const { delimiter, dirname, join, resolve } = win32;

export interface Launch {
  command: string;
  args: string[];
}

export interface ShimFs {
  exists(path: string): boolean;
  /** File text, or undefined when it cannot be read. */
  read(path: string): string | undefined;
}

const nodeFs: ShimFs = {
  exists: (p) => existsSync(p),
  read: (p) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return undefined;
    }
  },
};

const SCRIPT = /\.[cm]?js$/i;

/**
 * Finds the script an npm/pnpm `.cmd` shim runs. Both write the same shape: a quoted path that starts
 * with `%dp0%` (npm) or `%~dp0` (older npm, pnpm), ends in `.js`, and is followed by `%*`.
 */
export function scriptFromShim(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(rem\b|::)/i.test(line)) continue;
    const m = /"%(?:~dp0|dp0%)[\\/]*([^"%]+?\.[cm]?js)"\s+%\*/i.exec(line);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

/**
 * Windows only: turns a command that would run through a `.cmd` shim (and so through `cmd.exe`) into
 * `node <script>`, so the pid Krama records is the wrapper itself. Anything it cannot read with
 * confidence is returned unchanged and runs the old way.
 */
export function resolveDirectLaunch(
  cmd: Launch,
  o: {
    platform: NodeJS.Platform;
    env: Record<string, string | undefined>;
    execPath: string;
    cwd?: string;
    fs?: ShimFs;
  },
): Launch {
  if (o.platform !== 'win32') return cmd;
  const fs = o.fs ?? nodeFs;
  const base = cmd.command;
  const hasDir = /[\\/]/.test(base);
  const dirs = hasDir
    ? ['']
    : (Object.entries(o.env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '')
        .split(delimiter)
        .filter(Boolean);

  for (const dir of dirs) {
    const stem = hasDir ? resolve(o.cwd ?? '.', base) : join(dir, base);
    const ext = /\.[^\\/.]+$/.exec(stem)?.[0]?.toLowerCase();
    if (ext) {
      if (ext === '.cmd' || ext === '.bat') {
        if (fs.exists(stem)) return fromShim(stem) ?? cmd;
      } else if (SCRIPT.test(stem) && fs.exists(stem)) {
        return node(stem);
      } else if (fs.exists(stem)) return cmd;
      continue;
    }
    // Same order Windows tries: a real executable wins over a shim.
    if (fs.exists(`${stem}.exe`) || fs.exists(`${stem}.com`)) return cmd;
    if (fs.exists(`${stem}.cmd`)) return fromShim(`${stem}.cmd`) ?? cmd;
  }
  return cmd;

  function node(script: string, nodeExe = o.execPath): Launch {
    return { command: nodeExe, args: [script, ...cmd.args] };
  }

  function fromShim(shim: string): Launch | undefined {
    const text = fs.read(shim);
    const rel = text === undefined ? undefined : scriptFromShim(text);
    if (!rel) return undefined;
    const shimDir = dirname(shim);
    const script = resolve(shimDir, rel);
    if (!fs.exists(script)) return undefined;
    // The shim prefers a node.exe next to itself; so do we.
    const local = join(shimDir, 'node.exe');
    return node(script, fs.exists(local) ? local : o.execPath);
  }
}
