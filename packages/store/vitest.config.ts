import { defineConfig } from 'vitest/config';

// Every test opens its own embedded Postgres (WASM) and migrates it. That is slow to start on loaded CI runners
// (macOS and Windows runners have few cores and run every package's tests at once), so on CI the files run one at a
// time and the limits are wider. Locally the files still run in parallel, unless they are given a hosted Postgres:
// they all use that one database, empty its tables and switch its triggers off, so two files at once break each other.
const ci = !!process.env['CI'];
const oneFileAtATime = ci || !!process.env['KRAMA_TEST_POSTGRES_URL'];

// scripts/test.mjs sets VITEST_MAX_WORKERS for every package, and Vitest lets it win over `fileParallelism`.
if (oneFileAtATime) delete process.env['VITEST_MAX_WORKERS'];

export default defineConfig({
  test: {
    testTimeout: ci ? 180_000 : 60_000,
    hookTimeout: ci ? 180_000 : 60_000,
    fileParallelism: !oneFileAtATime,
  },
});
