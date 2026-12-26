#!/usr/bin/env node
// Builds the Krama images for linux/amd64 and linux/arm64 with `docker buildx` (or `podman build`). Plain Node, no shell
// (ADR-0002): the release pipeline calls it, and so can a person on Windows, macOS or Linux.
//
//   node deploy/images/scripts/build-images.mjs [--image runner|server|all] [--tag 0.1.0] [--registry ghcr.io/kramahq]
//        [--platform linux/amd64,linux/arm64] [--load | --push | --oci-dir <dir>] [--engine docker|podman]
//        [--builder <name>] [--extra-wrappers a2a-copilot,a2a-opencode] [--omit-wrappers a2a-codex] [--dry-run]
//
// With none of --load, --push and --oci-dir the build runs and keeps its result in the build cache only (a check that
// the images build). Nothing is pushed unless --push is given.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const IMAGES_DIR = resolve(here, '..');
export const REPO_ROOT = resolve(IMAGES_DIR, '..', '..');
export const DEFAULT_PLATFORMS = ['linux/amd64', 'linux/arm64'];
const IMAGE_NAMES = { runner: 'runner', server: 'server' };

export function readVersions() {
  return JSON.parse(readFileSync(join(IMAGES_DIR, 'versions.json'), 'utf8'));
}

export function parseArgs(argv) {
  const o = {
    images: ['runner', 'server'],
    tag: 'dev',
    registry: 'ghcr.io/kramahq',
    platforms: DEFAULT_PLATFORMS,
    mode: 'cache',
    engine: 'docker',
    extraWrappers: [],
    omitWrappers: [],
    dryRun: false,
  };
  const need = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--image': {
        const v = need(i++, a);
        if (v !== 'all' && !IMAGE_NAMES[v])
          throw new Error(`Unknown image "${v}": use runner, server or all`);
        o.images = v === 'all' ? ['runner', 'server'] : [v];
        break;
      }
      case '--tag':
        o.tag = need(i++, a);
        break;
      case '--registry':
        o.registry = need(i++, a).replace(/\/+$/, '');
        break;
      case '--platform':
        o.platforms = need(i++, a)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case '--engine': {
        const v = need(i++, a);
        if (v !== 'docker' && v !== 'podman') throw new Error('--engine must be docker or podman');
        o.engine = v;
        break;
      }
      case '--builder':
        o.builder = need(i++, a);
        break;
      case '--extra-wrappers':
        o.extraWrappers = need(i++, a)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case '--omit-wrappers':
        o.omitWrappers = need(i++, a)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case '--oci-dir':
        o.mode = 'oci';
        o.ociDir = resolve(need(i++, a));
        break;
      case '--load':
        o.mode = 'load';
        break;
      case '--push':
        o.mode = 'push';
        break;
      case '--dry-run':
        o.dryRun = true;
        break;
      case '--help':
      case '-h':
        o.help = true;
        break;
      default:
        throw new Error(`Unknown option ${a}`);
    }
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(o.tag)) throw new Error(`Invalid tag "${o.tag}"`);
  for (const p of o.platforms)
    if (!DEFAULT_PLATFORMS.includes(p))
      throw new Error(`Unsupported platform "${p}": use ${DEFAULT_PLATFORMS.join(' or ')}`);
  if (o.mode === 'load' && o.platforms.length !== 1)
    throw new Error(
      '--load keeps one platform in the local image store: also pass --platform linux/amd64 or linux/arm64',
    );
  if (o.engine === 'podman' && o.mode === 'oci') throw new Error('--oci-dir needs docker buildx');
  return o;
}

/** The pins a wrapper name is given in versions.json ("a2a-copilot" -> "a2a-copilot@3.2.0"). */
function extraPins(names, versions) {
  return names.map((n) => {
    const v = versions.optionalWrappers?.[n];
    if (!v)
      throw new Error(
        `"${n}" is not an optional wrapper: ${Object.keys(versions.optionalWrappers ?? {}).join(', ')}`,
      );
    return `${n}@${v}`;
  });
}

/**
 * The commands that build what `opts` asks for. Pure: nothing runs here, so the plan can be checked (and printed by
 * --dry-run) without a container engine.
 */
export function planBuild(opts, versions = readVersions(), revision = 'unknown') {
  const commands = [];
  for (const image of opts.images) {
    const ref = `${opts.registry}/${IMAGE_NAMES[image]}:${opts.tag}`;
    const buildArgs = {
      NODE_IMAGE: versions.nodeImage,
      PNPM_VERSION: versions.pnpm,
      REVISION: revision,
      ...(image === 'runner'
        ? {
            RUNNER_VERSION: opts.tag,
            OMIT_WRAPPERS: opts.omitWrappers.join(' '),
            EXTRA_WRAPPERS: extraPins(opts.extraWrappers, versions).join(' '),
          }
        : { SERVER_VERSION: opts.tag }),
    };
    const file = `deploy/images/${image}/Dockerfile`;
    const args =
      opts.engine === 'podman'
        ? ['build', '--platform', opts.platforms.join(','), '--manifest', ref, '-f', file]
        : ['buildx', 'build', '--platform', opts.platforms.join(','), '-f', file, '-t', ref];
    if (opts.engine === 'docker' && opts.builder) args.push('--builder', opts.builder);
    for (const [k, v] of Object.entries(buildArgs))
      if (v !== '') args.push('--build-arg', `${k}=${v}`);
    if (opts.engine === 'docker') {
      if (opts.mode === 'push') args.push('--push');
      else if (opts.mode === 'load') args.push('--load');
      else if (opts.mode === 'oci')
        args.push(
          '--output',
          `type=oci,dest=${join(opts.ociDir, `${IMAGE_NAMES[image]}-${opts.tag}.tar`)}`,
        );
    }
    args.push('.');
    commands.push({ image, ref, command: opts.engine, args, cwd: REPO_ROOT });
    if (opts.engine === 'podman' && opts.mode === 'push')
      commands.push({
        image,
        ref,
        command: 'podman',
        args: ['manifest', 'push', '--all', ref, `docker://${ref}`],
        cwd: REPO_ROOT,
      });
  }
  return commands;
}

const quote = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : JSON.stringify(s));

function gitRevision() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

export function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log('See the header of deploy/images/scripts/build-images.mjs, and deploy/README.md.');
    return 0;
  }
  const plan = planBuild(opts, readVersions(), gitRevision());
  if (opts.mode === 'push') console.log(`This pushes ${plan.map((c) => c.ref).join(', ')}.`);
  for (const step of plan) {
    console.log(`$ ${step.command} ${step.args.map(quote).join(' ')}`);
    if (opts.dryRun) continue;
    const r = spawnSync(step.command, step.args, { cwd: step.cwd, stdio: 'inherit' });
    if (r.error) {
      console.error(`Cannot run ${step.command}: ${r.error.message}`);
      return 1;
    }
    if (r.status !== 0) return r.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
