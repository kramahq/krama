// Fails a pack (and so a publish) when the package.json of the current folder points at a file that is not there:
// `main`, `types`, every `bin`, every `exports` target and every `files` entry, plus the README and LICENSE npm shows.
// The fields are read as they are published: pnpm puts `publishConfig.main`, `.bin`, `.exports` (and the like) in place of
// the package's own when it packs. It also fails when a runtime dependency is a private workspace package, which npm
// could never install: such a package is bundled (scripts/bundle-package.mjs) and belongs in `devDependencies`.
// Run as each published package's `prepack`, after the build, so a tarball never ships an export that resolves to
// nothing.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dir = process.cwd();
const source = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const OVERRIDABLE = [
  'main',
  'module',
  'types',
  'typings',
  'bin',
  'exports',
  'browser',
  'typesVersions',
];
const pkg = { ...source };
for (const k of OVERRIDABLE)
  if (source.publishConfig?.[k] !== undefined) pkg[k] = source.publishConfig[k];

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

// The workspace's private packages, by name.
const root = resolve(dir, '..', '..');
const privateNames = new Set();
for (const group of ['apps', 'packages', 'protocol', 'runner', 'ee', 'deploy']) {
  let entries = [];
  try {
    entries = readdirSync(join(root, group), { withFileTypes: true });
  } catch {
    continue;
  }
  for (const e of entries) {
    const file = join(root, group, e.name, 'package.json');
    if (!e.isDirectory() || !existsSync(file)) continue;
    const p = JSON.parse(readFileSync(file, 'utf8'));
    if (p.private && p.name) privateNames.add(p.name);
  }
}
const privateDeps = ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((field) =>
  Object.keys(pkg[field] ?? {})
    .filter((n) => privateNames.has(n))
    .map((n) => `${n} (${field})`),
);
if (privateDeps.length) {
  console.error(
    `${pkg.name}: depends on private packages that npm cannot install: ${privateDeps.join(', ')}. Bundle them and list them in devDependencies.`,
  );
  process.exit(1);
}
console.log(
  `${pkg.name}: every path package.json points at is present, and it depends on no private package`,
);
