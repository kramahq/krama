// Bundles the runner command line for npm (`pnpm build` runs it after `tsc -b`): the runner packages it is made of are
// private, so their code goes into `bundle/` with it, and the published package.json (its `publishConfig`) points
// there. The workspace itself keeps using `dist/`. See scripts/bundle-package.mjs at the repository root.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundlePackage } from '../../../scripts/bundle-package.mjs';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));

await bundlePackage({
  dir,
  entries: { index: 'dist/index.js', bin: 'dist/bin.js', 'launcher-bin': 'dist/launcher-bin.js' },
  // The version the runner reports is the package's (the release pipeline's own build sets it the same way).
  define: {
    __KRAMA_RUNNER_VERSION__: JSON.stringify(process.env.KRAMA_RUNNER_VERSION?.trim() || version),
  },
  dts: { input: 'dist/index.d.ts', output: 'bundle/index.d.ts' },
});
