import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BackendDescriptor } from '@kramahq/contract';
import { afterAll, describe, expect, it } from 'vitest';
import {
  agentConfigFiles,
  checkoutOf,
  filesRoot,
  loadPackDir,
  parseGitSource,
  withAbsolutePaths,
} from '../src/index.js';

describe('withAbsolutePaths', () => {
  const dir = resolve('/packs/sdlc');
  const config = {
    agentCard: { name: 'a' },
    memory: {
      instructions: './agents/a/memory/instructions.md',
      skills: ['./agents/a/memory/skills/x', resolve('/elsewhere/skill')],
    },
  };

  it('makes the file paths absolute against the directory they were written for, leaving the rest alone', () => {
    const out = withAbsolutePaths(config, dir) as typeof config;
    expect(out.memory.instructions).toBe(resolve(dir, 'agents/a/memory/instructions.md'));
    expect(out.memory.skills).toEqual([
      resolve(dir, 'agents/a/memory/skills/x'),
      resolve('/elsewhere/skill'),
    ]);
    expect(out.agentCard).toEqual({ name: 'a' });
  });

  it('does the same for the workspace block, and leaves instructions written in it alone', () => {
    const at = (workspace: unknown) =>
      withAbsolutePaths({ workspace }, dir) as { workspace: Record<string, unknown> };
    expect(at({ instructions: './a.md', skills: ['./s'] }).workspace).toEqual({
      instructions: resolve(dir, 'a.md'),
      skills: [resolve(dir, 's')],
    });
    expect(at({ instructions: { text: 'Be brief.' } }).workspace).toEqual({
      instructions: { text: 'Be brief.' },
    });
  });

  it('does not change its input, and passes a config without files through', () => {
    withAbsolutePaths(config, dir);
    expect(config.memory.instructions).toBe('./agents/a/memory/instructions.md');
    const plain = { agentCard: {}, claude: {} };
    expect(withAbsolutePaths(plain, dir)).toBe(plain);
  });
});

describe('the folder an agent’s files belong to', () => {
  const tree = resolve('/worktrees/abc');

  it('is the pack’s own folder for a config in the pack, and the checkout for an agent from git', () => {
    const pack = resolve(tree, 'packs/delivery');
    expect(filesRoot({ dir: pack })).toBe(pack);
    expect(filesRoot({ dir: resolve(tree, 'agents/dev'), checkout: tree })).toBe(tree);
    expect(filesRoot({})).toBeUndefined();
  });

  it('is never above the checkout, whatever the path says', () => {
    const dir = resolve(tree, 'agents/dev');
    for (const path of ['agents/dev', './agents/dev/', 'agents/../agents/../agents/dev'])
      expect(checkoutOf(dir, path)).toBe(tree);
    expect(checkoutOf(dir, 'agents\\..\\agents\\dev')).toBe(tree);
    expect(checkoutOf(tree, '')).toBe(tree);
    expect(checkoutOf(dir, '../../../etc')).toBe(dir);
  });

  it('is refused in a git source that leaves its repository', () => {
    for (const path of ['../x', 'a/../../x', 'a/../a', 'a\\..\\x', 'C:/x'])
      for (const source of [`github.com/a/b@v1#${path}`, { url: 'u', ref: 'v1', path }])
        expect(parseGitSource(source)).toEqual({
          error: expect.stringContaining('inside its repository'),
        });
    expect(parseGitSource('github.com/a/b@v1#a/b..c')).toMatchObject({ path: 'a/b..c' });
  });

  it('goes with the config an agent is started from', () => {
    const dir = resolve(tree, 'packs/delivery');
    expect(agentConfigFiles({ dir, config: { memory: { instructions: './a.md' } } })).toEqual({
      config: { memory: { instructions: resolve(dir, 'a.md') } },
      root: dir,
    });
    expect(agentConfigFiles({ config: { fake: {} } })).toEqual({ config: { fake: {} } });
    expect(agentConfigFiles({ dir })).toBeUndefined();
  });
});

describe('files of a loaded pack', () => {
  const base = mkdtempSync(join(tmpdir(), 'krama pack files '));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const fake = {
    id: 'a2a-fake',
    providerKey: 'fake',
    capabilities: { canOrchestrate: true, cost: 'not_reported' },
    env: [],
    options: [],
  } as unknown as BackendDescriptor;
  const write = (dir: string, agents: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'krama-pack.yaml'),
      `name: p\nversion: 0.1.0\ndescription: d\norchestrator: lead\nagents:\n${agents}`,
    );
  };
  const load = (instructions: string) => {
    const dir = join(base, 'packs', 'p');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(base, 'shared'), { recursive: true });
    writeFileSync(join(base, 'shared', 'i.md'), 'x');
    writeFileSync(join(dir, 'i.md'), 'x');
    write(
      dir,
      `  lead:\n    description: d\n    config: { agentCard: { name: lead, description: d }, fake: {}, memory: { instructions: "${instructions}" } }\n`,
    );
    return loadPackDir(dir, { backends: { list: () => [fake], get: () => fake } });
  };

  it('is said when the pack is checked, not when a colleague’s run fails', async () => {
    const said = (await load('../../shared/i.md')).issues.filter(
      (i) => i.code === 'file_outside_source',
    );
    expect(said).toMatchObject([
      { severity: 'warning', message: expect.stringContaining("outside the pack's folder") },
    ]);
    expect((await load('./i.md')).issues.some((i) => i.code === 'file_outside_source')).toBe(false);
  });

  it('of an agent from git belong to the checkout the source names, however its path is written', async () => {
    const checkout = join(base, 'worktrees', 'abc');
    const dev = join(checkout, 'agents', 'dev');
    mkdirSync(dev, { recursive: true });
    writeFileSync(
      join(dev, 'config.json'),
      JSON.stringify({ agentCard: { name: 'lead', description: 'd' }, fake: {} }),
    );
    for (const path of ['agents/dev', 'agents/dev/config.json', 'agents/dev/config.json/.']) {
      write(join(base, 'g'), `  lead:\n    description: d\n    git: "u@v1#${path}"\n`);
      const at = join(checkout, path);
      const l = await loadPackDir(join(base, 'g'), {
        backends: { list: () => [fake], get: () => fake },
        resolveGit: async () => ({ dir: at, sha: 'abc', checkout }),
      });
      expect(agentConfigFiles(l.agents['lead']!)!.root).toBe(checkout);
    }
  });
});
