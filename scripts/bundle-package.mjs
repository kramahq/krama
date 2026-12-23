// Bundles a published package (kramahq, @kramahq/runner-cli) into its `bundle/` folder, so the tarball needs none of
// the private workspace packages: their code is copied in, and only third-party packages and the other published
// @kramahq packages stay imports. Run by the package's own `scripts/bundle.mjs`, after `tsc -b`, from the build output
// in `dist/` (the same JavaScript the tests run).
//
// It fails when the bundle imports a package that the package.json does not list in `dependencies` (and names the
// package that needs it and the range that one asks for), and when an emitted .d.ts still imports a private package.
import { builtinModules, createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const isBare = (p) => !p.startsWith('.') && !isAbsolute(p) && !/^[A-Za-z]:[\\/]/.test(p);
/** `@scope/name/sub/path` -> `@scope/name`, `name/sub` -> `name`. */
const packageOf = (p) => (p.startsWith('@') ? p.split('/').slice(0, 2).join('/') : p.split('/')[0]);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
/**
 * Loads a build tool from the devDependencies of the package being bundled, not of the repository root: an image build
 * installs only the packages it filters for (`pnpm install --filter "@kramahq/server..."`), without the root's.
 */
const tool = async (dir, name) =>
  import(pathToFileURL(createRequire(join(dir, 'package.json')).resolve(name)).href);

/** The package.json of the package `file` belongs to (the nearest one above it), with its folder. */
function ownerOf(file) {
  let dir = dirname(file);
  for (;;) {
    if (existsSync(join(dir, 'package.json')))
      return { dir, pkg: readJson(join(dir, 'package.json')) };
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * @param {object} o
 * @param {string} o.dir the package folder
 * @param {Record<string, string>} o.entries output name -> input file (absolute, or relative to `dir`)
 * @param {string[]} [o.external] the published @kramahq packages that stay imports (they are `dependencies`)
 * @param {{ from: string, to: string }[]} [o.assets] files or folders copied into `bundle/` (`to` is relative to it)
 * @param {Record<string, string>} [o.define] esbuild `define`
 * @param {{ input: string, output: string }} [o.dts] a .d.ts to bundle the same way (paths relative to `dir`)
 */
export async function bundlePackage(o) {
  const pkg = readJson(join(o.dir, 'package.json'));
  const out = join(o.dir, 'bundle');
  const external = new Set(o.external ?? []);
  const allowed = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]);
  for (const name of external)
    if (!allowed.has(name))
      throw new Error(`${pkg.name}: ${name} stays an import, so it must be in dependencies`);
  const internal = (name) =>
    (name === 'kramahq' || name.startsWith('@kramahq/')) && !external.has(name);

  const { build } = await tool(o.dir, 'esbuild');
  rmSync(out, { recursive: true, force: true });
  /** Third-party package -> the packages whose code imports it. */
  const imported = new Map();
  const result = await build({
    absWorkingDir: o.dir,
    entryPoints: Object.fromEntries(
      Object.entries(o.entries).map(([name, file]) => [
        name,
        isAbsolute(file) ? file : join(o.dir, file),
      ]),
    ),
    outdir: out,
    // Every file lands in `bundle/` itself (no sub-folders), so a path the code builds from `import.meta.url`
    // (`./agent.js`) means the same thing in every chunk.
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    define: o.define ?? {},
    plugins: [
      {
        name: 'krama-externals',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (args) => {
            if (!isBare(args.path)) return undefined;
            if (builtins.has(args.path) || args.path.startsWith('node:'))
              return { path: args.path, external: true };
            const name = packageOf(args.path);
            if (internal(name)) return undefined;
            const from = ownerOf(args.importer)?.pkg;
            const list = imported.get(name) ?? [];
            list.push({
              by: from?.name ?? args.importer,
              range: from?.dependencies?.[name] ?? from?.peerDependencies?.[name],
            });
            imported.set(name, list);
            return { path: args.path, external: true };
          });
        },
      },
    ],
  });

  const missing = [...imported].filter(([name]) => !allowed.has(name) && name !== pkg.name);
  if (missing.length) {
    const lines = missing.map(([name, by]) => {
      const seen = [...new Map(by.map((b) => [b.by, b.range])).entries()];
      return `  ${name} (${seen.map(([p, r]) => `${p}${r ? ` ${r}` : ''}`).join(', ')})`;
    });
    throw new Error(
      `${pkg.name}: the bundle imports packages that are not in its dependencies:\n${lines.join('\n')}`,
    );
  }
  const unused = [...allowed].filter((n) => !imported.has(n) && !external.has(n));
  if (unused.length)
    console.warn(`${pkg.name}: dependencies the bundle does not import: ${unused.join(', ')}`);

  for (const a of o.assets ?? []) {
    const to = join(out, a.to);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(isAbsolute(a.from) ? a.from : join(o.dir, a.from), to, { recursive: true });
  }

  if (o.dts) await bundleDts(o.dir, o.dts, internal, pkg.name);

  const bytes = Object.values(result.metafile.outputs).reduce((s, x) => s + x.bytes, 0);
  console.log(
    `${pkg.name}: bundled into ${relative(o.dir, out) || '.'}${sep} (${(bytes / 1024).toFixed(0)} KiB of JavaScript)`,
  );
}

async function bundleDts(dir, { input, output }, internal, name) {
  const { rollup } = await tool(dir, 'rollup');
  const { dts } = await tool(dir, 'rollup-plugin-dts');
  const bundle = await rollup({
    input: join(dir, input),
    // Inline the types of the private packages; every other import (node, third-party, published) stays one.
    external: (id) => isBare(id) && !internal(packageOf(id)),
    plugins: [dts({ respectExternal: true })],
    onwarn: (w, warn) => {
      if (w.code !== 'CIRCULAR_DEPENDENCY') warn(w);
    },
  });
  const file = join(dir, output);
  await bundle.write({ file, format: 'es' });
  await bundle.close();
  const text = readFileSync(file, 'utf8');
  const leaks = [...text.matchAll(/(?:from|import\()\s*['"]((?:@kramahq\/)[^'"]+|kramahq)['"]/g)]
    .map((m) => packageOf(m[1]))
    .filter((n) => internal(n));
  if (leaks.length)
    throw new Error(
      `${name}: ${output} still imports private packages: ${[...new Set(leaks)].join(', ')}`,
    );
}

/** The package folder a workspace dependency is linked from (`node_modules/<name>`), with the links followed. */
export const workspacePackageDir = (dir, name) =>
  realpathSync(join(dir, 'node_modules', ...name.split('/')));
