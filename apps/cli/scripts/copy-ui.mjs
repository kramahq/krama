// Puts the built web app inside the CLI package, so `npx kramahq serve` serves it with no flag. Run as `prepack`:
// copies <from> (default ../ui/dist, the build of apps/ui) to <to> (default ./ui, listed in `files`), and fails the
// pack when there is no built app, so the package is never published without one. `--clean` removes <to> again
// (`postpack`), so a checkout does not keep a stale copy that would shadow apps/ui/dist.
//
//   node scripts/copy-ui.mjs [--from <dir>] [--to <dir>] [--clean]
import { cpSync, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const from = resolve(opt('--from', '../ui/dist'));
const to = resolve(opt('--to', 'ui'));

rmSync(to, { recursive: true, force: true });
if (args.includes('--clean')) process.exit(0);

if (!existsSync(resolve(from, 'index.html'))) {
  console.error(
    `The web app is not built: ${resolve(from, 'index.html')} is missing. Run \`pnpm build\` at the repository root first; the kramahq package is not packed without it.`,
  );
  process.exit(1);
}
cpSync(from, to, { recursive: true });
console.log(`Copied the web app from ${from} to ${to}`);
