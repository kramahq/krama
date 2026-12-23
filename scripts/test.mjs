// Runs every package's tests, as many at a time as the machine has memory for. Turbo runs ten packages at once and vitest
// starts a worker for each core in every one of them, each with a database of its own: about 1 GB a worker. On a machine
// with many cores or little memory that ends with the kernel killing processes. Arguments go to turbo.
import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';

const GB = 1024 ** 3;
const PER_WORKER = 1.25 * GB;

/** How many packages at once, and how many workers in each. */
export function limits(availableBytes, cores) {
  const fit = Math.floor((availableBytes * 0.8) / PER_WORKER);
  const total = Math.max(1, Math.min(fit, cores * 2));
  const packages = Math.max(1, Math.floor(Math.sqrt(total)));
  return { packages, workers: Math.floor(total / packages) };
}

if (import.meta.main) {
  const available = process.availableMemory();
  const { packages, workers } = limits(available, availableParallelism());
  const env = { ...process.env };
  env.TURBO_CONCURRENCY ??= String(packages);
  env.VITEST_MAX_WORKERS ??= String(workers);
  console.log(
    `${(available / GB).toFixed(1)} GB available: ${env.TURBO_CONCURRENCY} packages at once, ${env.VITEST_MAX_WORKERS} workers each`,
  );
  const r = spawnSync('turbo', ['run', 'test', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  if (r.error) throw r.error;
  process.exit(r.status ?? 1);
}
