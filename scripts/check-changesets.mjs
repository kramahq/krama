// A changeset that names both a private and a public package makes `changeset version` fail (the release's first step).
// Run by `pnpm lint:changesets`, as part of `pnpm lint`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const packages = new Map();
for (const group of ['apps', 'packages', 'protocol', 'runner', 'ee']) {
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

const dir = join(root, '.changeset');
let bad = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(dir, file), 'utf8'));
  const names = (head?.[1] ?? '')
    .split(/\r?\n/)
    .map((l) => /^['"]?([^'":]+)['"]?\s*:/.exec(l.trim())?.[1])
    .filter(Boolean);
  const priv = names.filter((n) => packages.get(n) === true);
  const pub = names.filter((n) => packages.get(n) === false);
  if (priv.length && pub.length) {
    bad++;
    console.error(
      `.changeset/${file}: names private (${priv.join(', ')}) and public packages (${pub.join(', ')}); drop the private ones`,
    );
  }
}
if (bad) process.exit(1);
console.log('changesets: none mixes private and public packages');
