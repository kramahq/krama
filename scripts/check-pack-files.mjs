// Fails a pack (and so a publish) when the package.json of the current folder points at a file that is not there:
// `main`, `types`, every `bin`, every `exports` target and every `files` entry, plus the README and LICENSE npm shows.
// Run as each published package's `prepack`, after the build, so a tarball never ships an export that resolves to
// nothing.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.cwd();
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

const targets = new Set();
const add = (v) => {
  if (typeof v === 'string') targets.add(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) add(x);
};
add(pkg.main);
add(pkg.types);
add(pkg.bin);
add(pkg.exports);
for (const f of pkg.files ?? []) targets.add(f);
targets.add('README.md');
targets.add('LICENSE');

const missing = [];
for (const t of targets) {
  // A pattern export (`./schemas/*`) needs its folder; a plain path needs the file itself.
  const path = t.includes('*') ? t.slice(0, t.indexOf('*')) : t;
  if (!existsSync(join(dir, path))) missing.push(t);
}
if (missing.length) {
  console.error(
    `${pkg.name}: package.json points at ${missing.length === 1 ? 'a path that is' : 'paths that are'} missing: ${missing.join(', ')}. Run the build first.`,
  );
  process.exit(1);
}
console.log(`${pkg.name}: every path package.json points at is present`);
