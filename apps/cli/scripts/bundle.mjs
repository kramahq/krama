// Bundles the command line for npm (`pnpm build` runs it after `tsc -b`). The server, the engine, the runner and the
// other workspace packages it is made of are private, so their code goes into `bundle/`; the published package.json
// (its `publishConfig`) points `krama` there. @kramahq/contract and @kramahq/sdk are published and stay dependencies.
// The workspace itself keeps using `dist/`. See scripts/bundle-package.mjs at the repository root.
//
// Files the bundled code reads beside itself at run time, found through `import.meta.url`:
//   agent.js                    the demo's scripted agent, a separate process (`krama demo`); an entry of its own
//   runner-install/install.*    the runner install scripts the server hands out (`GET /install.sh`, `/install.ps1`)
// The web app is copied into `ui/` when the package is packed (scripts/copy-ui.mjs).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundlePackage, workspacePackageDir } from '../../../scripts/bundle-package.mjs';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const server = workspacePackageDir(dir, '@kramahq/server');
const runnerCli = workspacePackageDir(dir, '@kramahq/runner-cli');
const runnerInstall = workspacePackageDir(server, '@kramahq/runner-install');
const runnerVersion = JSON.parse(readFileSync(join(runnerCli, 'package.json'), 'utf8')).version;

await bundlePackage({
  dir,
  entries: { main: 'dist/main.js', agent: join(server, 'dist', 'demo', 'agent.js') },
  external: ['@kramahq/contract', '@kramahq/sdk'],
  define: {
    __KRAMA_RUNNER_VERSION__: JSON.stringify(
      process.env.KRAMA_RUNNER_VERSION?.trim() || runnerVersion,
    ),
  },
  assets: [
    { from: join(runnerInstall, 'scripts', 'install.sh'), to: 'runner-install/install.sh' },
    { from: join(runnerInstall, 'scripts', 'install.ps1'), to: 'runner-install/install.ps1' },
  ],
});
