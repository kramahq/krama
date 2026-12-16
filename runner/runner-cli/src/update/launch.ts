import { isNewerVersion } from '@kramahq/runner-protocol';
import { EXIT_ATTACH_AGAIN } from '../login/content.js';
import type { ChildLike } from '../supervisor.js';
import { EXIT_UPDATED } from './updater.js';
import type { VersionStore } from './versions.js';

export interface LaunchOptions {
  store: VersionStore;
  /** Starts the runner of one version as a child process. */
  start(program: string, version: string): ChildLike & { pid?: number | undefined };
  /** Whether the child of `version` is connected to the control plane and healthy. */
  healthy(version: string, pid: number | undefined): Promise<boolean>;
  signal: AbortSignal;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
  log(line: string): void;
  /** How long a newly switched-to version has to connect and be healthy before the launcher goes back. Default 2 minutes. */
  healthWindowMs?: number;
  /** How often health is looked at during that window. Default 1 s. */
  pollMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  healthyAfterMs?: number;
}

interface Exited {
  code: number | null;
  error?: Error;
}

/**
 * The launcher's loop (spec 5a.6): it starts the current version and keeps it running, switches to a newer version the
 * runner asks for (it exits with `EXIT_UPDATED` after unpacking one), and goes back to the previous version when the new one
 * does not connect and pass its health check within the window, or dies before it does. It never switches to an older
 * version except in that rollback, and it never starts a version that is not unpacked on disk. Returns the exit code of
 * `krama runner start`.
 */
export async function launch(o: LaunchOptions): Promise<number> {
  const initial = o.initialDelayMs ?? 1000;
  const max = o.maxDelayMs ?? 60_000;
  const healthyAfter = o.healthyAfterMs ?? 60_000;
  const window = o.healthWindowMs ?? 120_000;
  const poll = o.pollMs ?? 1000;
  const { store } = o;
  let delay = initial;

  /** Goes back to the previous version after `failed` did not work. Returns whether there was one to go back to. */
  const rollBack = async (failed: string, reason: string): Promise<boolean> => {
    const back = (await store.previous()) ?? (await store.probation())?.from;
    await store.clearProbation();
    await store.markBad(failed);
    if (!back || back === failed || !(await store.has(back))) {
      o.log(`${failed} did not work (${reason}) and there is no earlier version to go back to.`);
      return false;
    }
    await store.setCurrent(back);
    await store.setRollbackReport({
      failed,
      restored: back,
      reason,
      at: new Date(o.now()).toISOString(),
    });
    o.log(`${failed} did not work (${reason}). Went back to ${back}.`);
    return true;
  };

  while (!o.signal.aborted) {
    let version = await store.current();
    if (!version || !(await store.has(version))) {
      // The version named is not on disk (removed by hand, an update cut short): the previous one is the way out.
      const prev = await store.previous();
      if (prev && (await store.has(prev))) {
        o.log(`Version ${version ?? '(none)'} is not on this computer; using ${prev}.`);
        await store.setCurrent(prev);
        version = prev;
      } else {
        o.log('There is no runner version on this computer. Run the installer again.');
        return 1;
      }
    }
    const probation = await store.probation();
    const onProbation = probation?.to === version ? probation : undefined;
    const startedAt = o.now();
    const child = o.start(store.programOf(version), version);
    const onAbort = () => child.kill('SIGTERM');
    o.signal.addEventListener('abort', onAbort, { once: true });
    const exited = new Promise<Exited>((resolve) => {
      child.once('exit', (code) => resolve({ code }));
      child.once('error', (error) => resolve({ code: null, error }));
    });

    // A version just switched to is watched until it is healthy or its window is over.
    let verdict: 'healthy' | 'late' | undefined;
    let result: Exited | undefined;
    if (onProbation) {
      const deadline = startedAt + window;
      while (!result && !o.signal.aborted) {
        const raced = await Promise.race([exited, o.sleep(poll, o.signal).then(() => undefined)]);
        if (raced) {
          result = raced;
          break;
        }
        if (await o.healthy(version, child.pid).catch(() => false)) {
          verdict = 'healthy';
          break;
        }
        if (o.now() >= deadline) {
          verdict = 'late';
          break;
        }
      }
    }
    if (verdict === 'healthy') {
      await store.clearProbation();
      await store.prune([version, onProbation?.from]);
      o.log(`${version} is running and healthy.`);
    } else if (verdict === 'late') {
      o.signal.removeEventListener('abort', onAbort);
      child.kill('SIGTERM');
      await Promise.race([exited, o.sleep(5000, o.signal)]);
      const had = await rollBack(
        version,
        `it did not connect and pass its health check within ${Math.round(window / 1000)} s`,
      );
      if (had) continue;
      return 1;
    }
    result ??= await exited;
    o.signal.removeEventListener('abort', onAbort);
    if (o.signal.aborted) return 0;

    if (result.code === 0) return 0;
    if (result.code === EXIT_ATTACH_AGAIN) return EXIT_ATTACH_AGAIN;

    if (result.code === EXIT_UPDATED) {
      const pending = await store.pending();
      await store.clearPending();
      // Only forward: a pending version older than, or the same as, the running one is ignored.
      if (
        pending &&
        pending.to !== version &&
        isNewerVersion(pending.to, version) &&
        (await store.has(pending.to))
      ) {
        await store.setPrevious(version);
        await store.setCurrent(pending.to);
        await store.setProbation({
          to: pending.to,
          from: version,
          since: new Date(o.now()).toISOString(),
        });
        o.log(`Switching from ${version} to ${pending.to}.`);
        delay = initial;
        continue;
      }
      o.log('The runner asked for an update that is not there (or not newer). Starting it again.');
    } else if (onProbation && verdict !== 'healthy') {
      // It died before it was healthy: not a crash to ride out, a version that does not work here.
      const reason = result.error
        ? result.error.message
        : `it stopped with code ${result.code ?? 'unknown'} before it was healthy`;
      if (await rollBack(version, reason)) continue;
    }

    if (o.now() - startedAt >= healthyAfter) delay = initial;
    o.log(
      `The runner stopped unexpectedly${result.error ? ` (${result.error.message})` : result.code !== null ? ` (exit ${result.code})` : ''}. Starting it again in ${Math.round(delay / 100) / 10} s.`,
    );
    await o.sleep(delay, o.signal);
    delay = Math.min(max, delay * 2);
  }
  return 0;
}
