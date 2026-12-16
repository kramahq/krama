import { EXIT_ATTACH_AGAIN } from './login/content.js';

/** The part of a child process the supervisor uses. */
export interface ChildLike {
  kill(signal?: NodeJS.Signals): void;
  once(event: 'exit', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', fn: (e: Error) => void): unknown;
}

export interface SuperviseOptions {
  /** Starts the runner as a child process. */
  start(): ChildLike;
  /** Ends the supervision: the child is stopped and `supervise` returns 0. */
  signal: AbortSignal;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
  log(line: string): void;
  /** First wait before starting it again, doubled after each quick failure up to `maxDelayMs`. Default 1 s and 60 s. */
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** A child that ran this long counts as healthy: the wait starts over. Default 60 s. */
  healthyAfterMs?: number;
}

/**
 * Keeps the runner running (it is the program the login entries start). It starts the runner as a child process and starts
 * it again, after a growing wait, whenever it exits for any reason but a deliberate stop: exit code 0 (stopped on purpose)
 * and `EXIT_ATTACH_AGAIN` (the machine must be attached again, so restarting cannot help) end the supervision. It returns the
 * exit code `krama runner start` should end with.
 */
export async function supervise(o: SuperviseOptions): Promise<number> {
  const initial = o.initialDelayMs ?? 1000;
  const max = o.maxDelayMs ?? 60_000;
  const healthy = o.healthyAfterMs ?? 60_000;
  let delay = initial;
  while (!o.signal.aborted) {
    const startedAt = o.now();
    const child = o.start();
    const onAbort = () => child.kill('SIGTERM');
    o.signal.addEventListener('abort', onAbort, { once: true });
    const result = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
      child.once('exit', (code) => resolve({ code }));
      child.once('error', (error) => resolve({ code: null, error }));
    });
    o.signal.removeEventListener('abort', onAbort);
    if (o.signal.aborted) return 0;
    if (result.code === 0) return 0;
    if (result.code === EXIT_ATTACH_AGAIN) return EXIT_ATTACH_AGAIN;
    if (o.now() - startedAt >= healthy) delay = initial;
    o.log(
      `The runner stopped unexpectedly${result.error ? ` (${result.error.message})` : result.code !== null ? ` (exit ${result.code})` : ''}. Starting it again in ${Math.round(delay / 100) / 10} s.`,
    );
    await o.sleep(delay, o.signal);
    delay = Math.min(max, delay * 2);
  }
  return 0;
}
