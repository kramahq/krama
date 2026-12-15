import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { commandLineHasConfig, isLoopback, type Listener } from './listeners.js';

export interface LedgerEntry {
  id: string;
  pid: number;
  port: number;
  startedAt: string;
  /** Config file the wrapper was started with. Ledgers written before this field lack it. */
  configPath?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Atomic write: temp file then rename, retrying the transient `EBUSY`/`EPERM` that Windows can raise. */
export async function writeFileAtomic(file: string, data: string, mode?: number): Promise<void> {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw e;
      await sleep(25 * (i + 1));
    }
  }
}

export interface OrphanOps {
  isAlive(pid: number): boolean;
  /** True when something on `port` still answers like our agent. Guards against pid reuse. */
  answers(port: number): Promise<boolean>;
  kill(pid: number): Promise<void>;
  /** Who listens on `port`. Optional: without it only the recorded pid is tried. */
  listeners?(port: number): Promise<Listener[]>;
  /** Platform whose path rules apply when comparing command lines. */
  platform?: NodeJS.Platform;
}

/**
 * Records the processes Krama started so a crash (which leaves detached wrappers holding ports) can be
 * cleaned up on the next start. Only processes that are still alive AND still answer on their port are killed.
 */
export class Ledger {
  constructor(private readonly file: string) {}

  private read(): LedgerEntry[] {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(v)) return [];
      // Old files have no configPath; skip anything that is not an entry at all.
      return (v as Partial<LedgerEntry>[]).filter(
        (x): x is LedgerEntry =>
          !!x && typeof x.id === 'string' && Number.isFinite(x.pid) && Number.isFinite(x.port),
      );
    } catch {
      return [];
    }
  }

  async add(e: LedgerEntry): Promise<void> {
    await writeFileAtomic(
      this.file,
      JSON.stringify([...this.read().filter((x) => x.id !== e.id), e], null, 2),
    );
  }

  async remove(id: string): Promise<void> {
    const rest = this.read().filter((x) => x.id !== id);
    await writeFileAtomic(this.file, JSON.stringify(rest, null, 2));
  }

  entries(): LedgerEntry[] {
    return this.read();
  }

  /** Kills leftovers from a previous run; returns the ids that were reaped. Clears the ledger. */
  async reapOrphans(ops: OrphanOps): Promise<string[]> {
    const reaped: string[] = [];
    for (const e of this.read()) {
      if (ops.isAlive(e.pid) && (await ops.answers(e.port))) {
        await ops.kill(e.pid);
        reaped.push(e.id);
        continue;
      }
      // The recorded pid can be an intermediate process that is gone while the real wrapper lives on.
      // Ports get reused by unrelated programs, so a match needs the port AND our config path.
      if (!e.configPath || !ops.listeners) continue;
      const platform = ops.platform ?? process.platform;
      const hits = (await ops.listeners(e.port).catch(() => [])).filter(
        (l) =>
          l.pid !== process.pid &&
          isLoopback(l.address) &&
          commandLineHasConfig(l.commandLine, e.configPath!, platform),
      );
      for (const h of hits) await ops.kill(h.pid);
      if (hits.length) reaped.push(e.id);
    }
    await writeFileAtomic(this.file, '[]');
    return reaped;
  }
}
