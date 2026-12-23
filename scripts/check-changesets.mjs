// Only four packages are published (kramahq, @kramahq/sdk, @kramahq/contract, @kramahq/runner-cli); the rest are
// private and bundled into kramahq and @kramahq/runner-cli. A changeset names only published packages: one that names a
// private package would bump a version nobody installs and leave the change out of the changelog people read, and one
// that names both a private and a public package makes `changeset version` (the release's first step) fail.
// Run by `pnpm lint:changesets`, as part of `pnpm lint`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const packages = new Map();
for (const group of ['apps', 'packages', 'protocol', 'runner', 'ee', 'deploy']) {
  const dirs = [join(root, group)];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === 'package.json')) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name) packages.set(pkg.name, Boolean(pkg.private));
      return;
    }
    if (depth > 0)
      for (const e of entries)
        if (e.isDirectory() && e.name !== 'node_modules') walk(join(dir, e.name), depth - 1);
  };
  walk(dirs[0], 2);
}

/** Where the code of a private package is published. */
const RUNNER_SIDE = new Set([
  '@kramahq/agent-runtime',
  '@kramahq/runner-core',
  '@kramahq/runner-identity',
  '@kramahq/runner-link',
  '@kramahq/runner-protocol',
  '@kramahq/runner-ws',
]);
const shippedIn = (name) =>
  RUNNER_SIDE.has(name)
    ? "'kramahq' and '@kramahq/runner-cli'"
    : name === '@kramahq/runner-container' || name === '@kramahq/deploy-images'
      ? 'no npm package (it ships in the container images; leave it out)'
      : "'kramahq'";

const dir = join(root, '.changeset');
let bad = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(dir, file), 'utf8'));
  const names = (head?.[1] ?? '')
    .split(/\r?\n/)
    .map((l) => /^['"]?([^'":]+)['"]?\s*:/.exec(l.trim())?.[1])
    .filter(Boolean);
  for (const n of names) {
    if (!packages.has(n)) {
      bad++;
      console.error(`.changeset/${file}: names ${n}, which is not a package of this repository`);
    } else if (packages.get(n)) {
      bad++;
      console.error(
        `.changeset/${file}: names ${n}, which is private (not published); name ${shippedIn(n)} instead`,
      );
    }
  }
}
if (bad) process.exit(1);
console.log('changesets: every one names only published packages');
