// Builds the runner as ONE executable for one operating system: the runner bundled into a single file with esbuild, injected
// into a pinned Node binary as a Node single-executable application (SEA). Cross-platform Node, no shell scripts.
//
//   pnpm build && node scripts/package.mjs [--target win-x64] [--node-version 24.18.0] [--node-binary <file>] [--out dist-pkg]
//
// Targets: win-x64, win-arm64, linux-x64, linux-arm64, macos-x64, macos-arm64 (default: this machine). Output:
// <out>/krama-<target>[.exe] and a line in <out>/SHA256SUMS, the names install.sh and install.ps1 download.
//
// The pinned Node is downloaded from nodejs.org and checked against the SHA-256 list published beside it; the same list is
// the only place the pinned version's hashes come from. The release pipeline then signs SHA256SUMS and the release manifest
// with `scripts/release-sign.mjs` (the key is in its secret store, never here). The release PUBLIC key is built in from the
// environment (`KRAMA_RELEASE_PUBLIC_KEY`, the key file's text or its base64 line) or, without it, from the protocol package.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

/** The Node every runner release is built on. Changing it is a deliberate act: it is the runtime users get. */
export const PINNED_NODE = '24.18.0';
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const NODE_PLATFORM = {
  'win-x64': { dist: 'win-x64', archive: 'zip', binary: 'node.exe' },
  'win-arm64': { dist: 'win-arm64', archive: 'zip', binary: 'node.exe' },
  'linux-x64': { dist: 'linux-x64', archive: 'tar.gz', binary: 'bin/node' },
  'linux-arm64': { dist: 'linux-arm64', archive: 'tar.gz', binary: 'bin/node' },
  'macos-x64': { dist: 'darwin-x64', archive: 'tar.gz', binary: 'bin/node' },
  'macos-arm64': { dist: 'darwin-arm64', archive: 'tar.gz', binary: 'bin/node' },
};

export function hostTarget() {
  const os = { win32: 'win', linux: 'linux', darwin: 'macos' }[process.platform];
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  if (!os || !arch)
    throw new Error(`Unsupported build machine: ${process.platform} ${process.arch}`);
  return `${os}-${arch}`;
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

/** The Node binary for `target`, downloaded once into the cache and checked against nodejs.org's SHA256SUMS. */
export async function pinnedNode(target, version, cache) {
  const p = NODE_PLATFORM[target];
  if (!p) throw new Error(`Unknown target ${target}`);
  const dir = join(cache, `node-v${version}-${p.dist}`);
  const binary = join(dir, p.binary);
  if (existsSync(binary)) return binary;
  mkdirSync(dir, { recursive: true });
  const name = `node-v${version}-${p.dist}.${p.archive}`;
  const base = `https://nodejs.org/dist/v${version}`;
  const archive = join(cache, name);
  console.log(`Downloading ${name}`);
  await download(`${base}/${name}`, archive);
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const want = sums
    .split('\n')
    .find((l) => l.endsWith(`  ${name}`))
    ?.split(/\s+/)[0];
  if (!want) throw new Error(`${name} is not in the SHASUMS256.txt of Node ${version}`);
  if (sha256(archive) !== want) {
    rmSync(archive);
    throw new Error(`The download of ${name} does not match its published checksum`);
  }
  // bsdtar reads zip and tar.gz (it ships with Windows 10 and later; on Windows use it, not a Git Bash GNU tar).
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(tar, ['-xf', name, '-C', basename(dir), '--strip-components=1'], {
    cwd: cache,
    stdio: 'inherit',
  });
  rmSync(archive);
  return binary;
}

/** The runner and everything it imports, as one CommonJS file (a SEA embeds a single script). */
export async function bundle(outFile) {
  await build({
    entryPoints: [join(root, 'dist', 'bin.js')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    legalComments: 'none',
    // `ws` uses these native speed-ups when present; without them it uses plain JavaScript (no native modules, ADR-0002).
    external: ['bufferutil', 'utf-8-validate'],
    // A test release or a self-hosted build puts its own release public key in; otherwise the one in the protocol package stays.
    define: {
      ...(process.env.KRAMA_RELEASE_PUBLIC_KEY?.trim()
        ? {
            __KRAMA_RELEASE_PUBLIC_KEY__: JSON.stringify(
              process.env.KRAMA_RELEASE_PUBLIC_KEY.trim(),
            ),
          }
        : {}),
      // The release pipeline names the version it is building (the tag); the source says 0.0.0 until then.
      ...(process.env.KRAMA_RUNNER_VERSION?.trim()
        ? { __KRAMA_RUNNER_VERSION__: JSON.stringify(process.env.KRAMA_RUNNER_VERSION.trim()) }
        : {}),
    },
    logLevel: 'warning',
  });
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: hostTarget() },
      'node-version': { type: 'string', default: PINNED_NODE },
      'node-binary': { type: 'string' },
      out: { type: 'string', default: join(root, 'dist-pkg') },
      cache: { type: 'string', default: join(root, '.cache') },
    },
  });
  const target = values.target;
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  mkdirSync(values.cache, { recursive: true });
  if (!existsSync(join(root, 'dist', 'bin.js')))
    throw new Error('Run "pnpm build" first: dist/bin.js is missing');

  const script = join(out, 'krama.cjs');
  await bundle(script);

  const nodeBinary = values['node-binary']
    ? resolve(values['node-binary'])
    : await pinnedNode(target, values['node-version'], values.cache);
  // The blob must be made by the same Node version as the executable it goes into. It does not depend on the platform
  // (no code cache, no snapshot), so the build machine's pinned Node makes it for every target.
  const host = hostTarget();
  const blobNode =
    target === host ? nodeBinary : await pinnedNode(host, values['node-version'], values.cache);
  const config = join(out, 'sea-config.json');
  const blob = join(out, 'krama.blob');
  writeFileSync(
    config,
    JSON.stringify({
      main: script,
      output: blob,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
    }),
  );
  execFileSync(blobNode, ['--experimental-sea-config', config], { stdio: 'inherit' });

  const exe = join(out, `krama-${target}${target.startsWith('win') ? '.exe' : ''}`);
  copyFileSync(nodeBinary, exe);
  chmodSync(exe, 0o755);
  if (target.startsWith('macos') && process.platform === 'darwin')
    execFileSync('codesign', ['--remove-signature', exe], { stdio: 'inherit' });
  const { inject } = await import('postject');
  await inject(exe, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: SENTINEL,
    ...(target.startsWith('macos') ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  if (target.startsWith('macos')) {
    if (process.platform === 'darwin')
      execFileSync('codesign', ['--sign', '-', exe], { stdio: 'inherit' });
    else
      console.warn(
        'Built a macOS executable off macOS: it must be signed on a Mac before it is released.',
      );
  }
  for (const f of [script, config, blob]) rmSync(f, { force: true });

  // SHA256SUMS: one line per file, replacing an earlier line for the same file.
  const sumsFile = join(out, 'SHA256SUMS');
  const name = exe.slice(out.length + 1);
  const lines = existsSync(sumsFile)
    ? readFileSync(sumsFile, 'utf8')
        .split('\n')
        .filter((l) => l && !l.endsWith(`  ${name}`))
    : [];
  lines.push(`${sha256(exe)}  ${name}`);
  writeFileSync(sumsFile, `${lines.sort().join('\n')}\n`);
  console.log(`Built ${exe} (Node ${values['node-version']})`);
  return exe;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
