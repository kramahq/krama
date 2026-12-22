import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfig({
  // The same value scripts/bundle.mjs builds in, so the version test holds at every release.
  define: { __KRAMA_RUNNER_VERSION__: JSON.stringify(version) },
  // Tests start real child processes and servers; CI runners (notably Windows) can be slow.
  test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
