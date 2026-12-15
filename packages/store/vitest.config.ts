import { defineConfig } from 'vitest/config';

// Every test opens its own embedded Postgres (WASM) and migrates it. That is slow to start on loaded CI runners
// (macOS and Windows runners have few cores and run every package's tests at once), so on CI the files run one at a
// time and the limits are wider. Locally the files still run in parallel.
const ci = !!process.env['CI'];

export default defineConfig({
  test: {
    testTimeout: ci ? 180_000 : 60_000,
    hookTimeout: ci ? 180_000 : 60_000,
    fileParallelism: !ci,
  },
});
