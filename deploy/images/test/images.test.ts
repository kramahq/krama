import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error the build script is plain JavaScript
import {
  IMAGES_DIR,
  REPO_ROOT,
  parseArgs,
  planBuild,
  readVersions,
} from '../scripts/build-images.mjs';

const read = (...p: string[]) => readFileSync(join(IMAGES_DIR as string, ...p), 'utf8');
const versions = readVersions() as {
  node: string;
  nodeImage: string;
  pnpm: string;
  wrappers: Record<string, string>;
  optionalWrappers: Record<string, string>;
};

describe('the pins', () => {
  it('are the same in the Dockerfiles and versions.json', () => {
    for (const image of ['runner', 'server']) {
      const d = read(image, 'Dockerfile');
      expect(d).toContain(`ARG NODE_IMAGE=${versions.nodeImage}`);
      expect(d).toContain(`ARG PNPM_VERSION=${versions.pnpm}`);
    }
    expect(versions.nodeImage).toMatch(/^node:\d+\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}$/);
    expect(versions.nodeImage).toContain(`node:${versions.node}-`);
    expect(
      JSON.parse(readFileSync(join(REPO_ROOT as string, 'package.json'), 'utf8')).packageManager,
    ).toBe(`pnpm@${versions.pnpm}`);
  });

  it('install the wrapper versions the backend descriptors ask for', () => {
    const wrappers = JSON.parse(read('runner', 'wrappers', 'package.json')).dependencies as Record<
      string,
      string
    >;
    expect(wrappers).toEqual(versions.wrappers);
    for (const [name, version] of Object.entries({
      ...versions.wrappers,
      ...versions.optionalWrappers,
    })) {
      const d = JSON.parse(
        readFileSync(
          join(REPO_ROOT as string, 'runner', 'agent-runtime', 'src', 'backends', `${name}.json`),
          'utf8',
        ),
      );
      expect(d.package.install, name).toBe(`npm i -g ${name}@${version}`);
      expect(d.package.minVersion, name).toBe(version);
    }
    // Exact versions, never ranges.
    for (const v of Object.values(wrappers)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('the runner Dockerfile', () => {
  const d = read('runner', 'Dockerfile');
  it('runs as a numeric non-root user and has no package manager left', () => {
    expect(d).toMatch(/^USER 10001:10001$/m);
    expect(d).toMatch(/for tool in apt apt-get dpkg npm npx corepack yarn pip pip3/);
    expect(d).toContain('rm -rf /usr/local/lib/node_modules');
  });
  it('is multi-stage and builds on the build machine, not under emulation', () => {
    expect(d.match(/^FROM /gm)!.length).toBeGreaterThanOrEqual(3);
    expect(d).toMatch(/FROM --platform=\$BUILDPLATFORM \$\{NODE_IMAGE\} AS runner-build/);
    expect(d).toMatch(/FROM --platform=\$BUILDPLATFORM \$\{NODE_IMAGE\} AS wrappers/);
    expect(d).toContain('--os=linux --cpu="${cpu}" --libc=glibc');
    expect(d).toMatch(/amd64\) cpu=x64;; arm64\) cpu=arm64/);
  });
  it('starts the runner program under tini, with no shell form', () => {
    expect(d).toMatch(
      /^ENTRYPOINT \["\/usr\/bin\/tini", "--", "node", "\/opt\/krama\/runner\/dist\/main\.js"\]$/m,
    );
  });
  it('keeps secrets out of the image', () => {
    expect(d).not.toMatch(/KRAMA_JOIN_TOKEN|API_KEY|PASSWORD/);
  });
});

describe('the build script', () => {
  it('plans a multi-arch buildx build of both images, pinned, and pushes nothing by default', () => {
    const plan = planBuild(parseArgs(['--tag', '0.1.0']), versions, 'abc123');
    expect(plan.map((p: { ref: string }) => p.ref)).toEqual([
      'ghcr.io/kramahq/runner:0.1.0',
      'ghcr.io/kramahq/server:0.1.0',
    ]);
    const runner = plan[0];
    expect(runner.command).toBe('docker');
    expect(runner.args.slice(0, 4)).toEqual([
      'buildx',
      'build',
      '--platform',
      'linux/amd64,linux/arm64',
    ]);
    expect(runner.args).toContain(`NODE_IMAGE=${versions.nodeImage}`);
    expect(runner.args).toContain('RUNNER_VERSION=0.1.0');
    expect(runner.args).not.toContain('--push');
    expect(runner.args).not.toContain('--load');
    expect(runner.args.at(-1)).toBe('.');
  });

  it('pushes only when asked, and loads only one platform', () => {
    expect(planBuild(parseArgs(['--image', 'runner', '--push']), versions)[0].args).toContain(
      '--push',
    );
    expect(() => parseArgs(['--load'])).toThrow(/one platform/);
    expect(
      planBuild(
        parseArgs(['--image', 'runner', '--load', '--platform', 'linux/arm64']),
        versions,
      )[0].args,
    ).toContain('--load');
  });

  it('adds optional wrappers by their pinned versions, and refuses unknown ones', () => {
    const args = planBuild(
      parseArgs(['--image', 'runner', '--extra-wrappers', 'a2a-copilot,a2a-opencode']),
      versions,
    )[0].args;
    expect(args).toContain('EXTRA_WRAPPERS=a2a-copilot@3.1.0 a2a-opencode@2.2.0');
    expect(() =>
      planBuild(parseArgs(['--image', 'runner', '--extra-wrappers', 'evil']), versions),
    ).toThrow(/not an optional wrapper/);
  });

  it('refuses what it does not know', () => {
    expect(() => parseArgs(['--platform', 'linux/riscv64'])).toThrow(/Unsupported platform/);
    expect(() => parseArgs(['--tag', 'bad tag'])).toThrow(/Invalid tag/);
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown option/);
  });

  it('can use podman', () => {
    const plan = planBuild(
      parseArgs(['--image', 'runner', '--engine', 'podman', '--push']),
      versions,
    );
    expect(plan[0].command).toBe('podman');
    expect(plan[0].args).toContain('--manifest');
    expect(plan[1].args.slice(0, 3)).toEqual(['manifest', 'push', '--all']);
  });
});
