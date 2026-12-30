import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SpawnSpec } from '@kramahq/engine';
import { RunnerLink, memoryConnector } from '@kramahq/runner-link';
import { BUNDLE_FILES_FEATURE, type SpawnParams } from '@kramahq/runner-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentFilesError,
  RemoteAgentError,
  RemoteAgentRuntime,
  RunnerHub,
  carryAgentFiles,
  type SpawnBundle,
} from '../src/index.js';

const links: RunnerLink[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const text = (f: { data: string } | undefined) => Buffer.from(f?.data ?? '', 'base64').toString();

/** A pack's folder in a checkout of its own, with an agent that has instructions and a skill. */
function source(instructions = 'Write the smallest change.') {
  const checkout = mkdtempSync(join(tmpdir(), 'krama agent files '));
  dirs.push(checkout);
  const root = join(checkout, 'packs', 'delivery');
  const skill = join(root, 'skills', 'fix-bug');
  mkdirSync(join(skill, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'instructions.md'), instructions);
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: fix-bug\ndescription: Fix it.\n---\n');
  writeFileSync(join(skill, 'scripts', 'run.sh'), '#!/bin/sh\n');
  writeFileSync(join(checkout, 'secret.txt'), 'not the pack’s');
  const json = {
    agentCard: { name: 'developer' },
    fake: {},
    memory: {
      enabled: true,
      instructions: resolve(root, 'instructions.md'),
      skills: [resolve(root, 'skills/fix-bug')],
    },
  };
  return { checkout, root, skill, json };
}

describe('carryAgentFiles', () => {
  it('does the same for the workspace block, and sends the whole folder of its skills', async () => {
    const { root, skill, json } = source();
    writeFileSync(join(skill, 'forms.md'), 'More to read');
    const { memory, ...rest } = json;
    const { instructions, skills } = memory;
    const c = (await carryAgentFiles({ ...rest, workspace: { instructions, skills } }, root))!;
    expect(c.files.map((f) => f.path)).toEqual([
      'instructions/instructions.md',
      'skills/1/fix-bug/SKILL.md',
      'skills/1/fix-bug/forms.md',
      'skills/1/fix-bug/scripts/run.sh',
    ]);
    expect(c.json).toEqual({
      ...rest,
      workspace: {
        instructions: './agent-files/instructions/instructions.md',
        skills: ['./agent-files/skills/1/fix-bug'],
      },
    });
    // Of a skill named the old way, a wrapper reads only the folders it knows.
    expect((await carryAgentFiles(json, root))!.files.map((f) => f.path)).not.toContain(
      'skills/1/fix-bug/forms.md',
    );
    // Instructions written in the block are in the config already.
    expect(
      await carryAgentFiles({ workspace: { instructions: { text: 'Hi' } } }, root),
    ).toBeUndefined();
  });

  it('reads the files a config names, and points the config at where a runner puts them', async () => {
    const { root, json } = source();
    const before = structuredClone(json);
    const c = (await carryAgentFiles(json, root))!;
    expect(c.files.map((f) => f.path)).toEqual([
      'instructions/instructions.md',
      'skills/1/fix-bug/SKILL.md',
      'skills/1/fix-bug/scripts/run.sh',
    ]);
    expect(text(c.files[0])).toBe('Write the smallest change.');
    expect(c.json).toEqual({
      ...json,
      memory: {
        enabled: true,
        instructions: './agent-files/instructions/instructions.md',
        skills: ['./agent-files/skills/1/fix-bug'],
      },
    });
    expect(json).toEqual(before);
  });

  it('gives the same result wherever the source is kept', async () => {
    const [a, b] = [source(), source()];
    expect(await carryAgentFiles(a.json, a.root)).toEqual(await carryAgentFiles(b.json, b.root));
  });

  it('has nothing to carry for a config that names no files', async () => {
    expect(await carryAgentFiles({ fake: {} }, undefined)).toBeUndefined();
    expect(
      await carryAgentFiles({ memory: { enabled: false, skills: [] } }, undefined),
    ).toBeUndefined();
  });

  it('sends nothing from outside the source, by a path or through a link', async () => {
    const { checkout, root, json } = source();
    const outside = resolve(checkout, 'secret.txt');
    const by = (instructions: string) =>
      carryAgentFiles({ ...json, memory: { instructions } }, root);
    await expect(by(outside)).rejects.toThrow(
      /"secret.txt" is outside the folder the agent comes from/,
    );
    await expect(by('../../secret.txt')).rejects.toBeInstanceOf(AgentFilesError);
    // A junction needs no special right on Windows; a link to a file does, and is left out there without it.
    symlinkSync(checkout, join(root, 'skills', 'fix-bug', 'scripts', 'up'), 'junction');
    await expect(carryAgentFiles(json, root)).rejects.toThrow(/outside the folder/);
    try {
      symlinkSync(outside, join(root, 'link.md'));
    } catch (e) {
      if (process.platform !== 'win32') throw e;
      return;
    }
    await expect(by(join(root, 'link.md'))).rejects.toThrow(/outside the folder/);
  });

  it('never sends the repository’s own data', async () => {
    const { root, skill, json } = source();
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'url = https://token@example.com');
    mkdirSync(join(skill, '.git'));
    writeFileSync(join(skill, '.git', 'HEAD'), 'x');
    const c = (await carryAgentFiles(json, root))!;
    expect(c.files.some((f) => f.path.includes('.git'))).toBe(false);
    await expect(
      carryAgentFiles({ memory: { instructions: join(root, '.git', 'config') } }, root),
    ).rejects.toThrow(/repository's own data/);
  });

  it('says which file is missing, without saying where this server keeps the source', async () => {
    const { root } = source();
    const e = (await carryAgentFiles(
      { memory: { instructions: resolve(root, 'notes/gone.md') } },
      root,
    ).catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(`"notes/gone.md" is missing from the agent's source.`);
  });

  it('takes of a skill what a wrapper reads, so nothing else there can stop the agent', async () => {
    const { root, skill, json } = source();
    mkdirSync(join(skill, 'fonts'));
    writeFileSync(join(skill, 'fonts', 'big.ttf'), Buffer.alloc(9 * 1024 * 1024));
    writeFileSync(join(skill, 'README.md'), 'x');
    writeFileSync(join(skill, 'assets'), 'a file, not a folder');
    const c = (await carryAgentFiles(json, root))!;
    expect(c.files.map((f) => f.path).slice(1)).toEqual([
      'skills/1/fix-bug/SKILL.md',
      'skills/1/fix-bug/scripts/run.sh',
    ]);
  });

  it('wants SKILL.md under exactly that name, which a Linux machine looks for', async () => {
    const { root, skill, json } = source();
    renameSync(join(skill, 'SKILL.md'), join(skill, 'x'));
    renameSync(join(skill, 'x'), join(skill, 'skill.md'));
    await expect(carryAgentFiles(json, root)).rejects.toThrow(
      /"skills\/fix-bug" has no file named exactly SKILL\.md/,
    );
  });

  it('comes to an end when links in a skill fan out', async () => {
    const { root, skill, json } = source();
    const at = (n: number) => join(root, `d${n}`);
    for (let n = 0; n <= 30; n++) mkdirSync(at(n));
    for (let n = 0; n < 30; n++)
      for (const name of ['a', 'b']) symlinkSync(at(n + 1), join(at(n), name), 'junction');
    symlinkSync(at(0), join(skill, 'assets'), 'junction');
    await expect(carryAgentFiles(json, root)).rejects.toThrow(/too many to send/);
  });

  it('refuses more than one agent may bring', async () => {
    const { root, skill, json } = source();
    writeFileSync(join(skill, 'scripts', 'big.bin'), Buffer.alloc(8 * 1024 * 1024));
    await expect(carryAgentFiles(json, root)).rejects.toThrow(
      /too many to send: at most 1000 files and 8 MB/,
    );
  });

  it('keeps a script runnable, also from Windows, which does not know that it is one', async () => {
    const { root, skill, json } = source();
    chmodSync(join(skill, 'scripts', 'run.sh'), 0o755);
    const c = (await carryAgentFiles(json, root))!;
    expect(c.files.map((f) => f.executable)).toEqual([undefined, undefined, true]);
  });

  it.skipIf(process.platform === 'win32')('refuses names not every system can hold', async () => {
    const { root, skill, json } = source();
    writeFileSync(join(skill, 'scripts', 'RUN.sh'), 'x');
    await expect(carryAgentFiles(json, root)).rejects.toThrow(/upper and lower case/);
    rmSync(join(skill, 'scripts', 'RUN.sh'));
    mkdirSync(join(skill, 'scripts', 'Run.sh'));
    writeFileSync(join(skill, 'scripts', 'Run.sh', 'x'), 'x');
    await expect(carryAgentFiles(json, root)).rejects.toThrow(/file or folder only in upper/);
    rmSync(join(skill, 'scripts', 'Run.sh'), { recursive: true });
    writeFileSync(join(skill, 'scripts', 'a:b.md'), 'x');
    await expect(carryAgentFiles(json, root)).rejects.toThrow(/not every system can hold/);
  });
});

/** A runner that starts nothing: it reads the bundle it was told to start from, as a real one does. */
async function runner(o: { kind?: 'inprocess' | 'client' | 'hosted'; features?: string[] } = {}) {
  const kind = o.kind ?? 'client';
  const hub = new RunnerHub();
  const bundles: { digest: string; bundle: SpawnBundle }[] = [];
  const errors: unknown[] = [];
  const link: RunnerLink = new RunnerLink({
    connect: memoryConnector((t) => hub.accept(t, { orgId: 'org_a', runnerId: 'rnr_x', kind })),
    runner: { id: 'rnr_x', kind, version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    features: o.features ?? [BUNDLE_FILES_FEATURE],
    handlers: {
      request: async (req) => {
        if (req.method !== 'agent.spawn') throw new Error(req.method);
        const p: SpawnParams = req.params;
        const got = await link.request('bundle.fetch', { digest: p.bundle.digest });
        bundles.push({
          digest: p.bundle.digest,
          bundle: JSON.parse(Buffer.from(got.data, 'base64').toString()) as SpawnBundle,
        });
        return {
          agent: {
            agentInstanceId: p.agentInstanceId,
            runId: p.runId,
            digest: p.bundle.digest,
            backend: p.backend,
            role: p.role,
            status: 'idle',
            startedAt: new Date().toISOString(),
            restarts: 0,
          },
          alreadyRunning: false,
        };
      },
      stream: (s) => s.abort('agent_not_running', { dispatched: false }),
    },
  });
  links.push(link);
  await link.start();
  let n = 0;
  const rt = new RemoteAgentRuntime({
    hub,
    orgId: 'org_a',
    ids: { next: (p) => `${p}_${++n}` },
    endpoints: () => ({}),
    onError: (e) => errors.push(e),
    backendAuth: () => ({ default: 'apiKey', modes: [{ mode: 'apiKey' }] }) as never,
  });
  const start = (s: { json: Record<string, unknown>; root: string }) =>
    rt.spawn({
      definition: {
        id: 'developer',
        role: 'developer',
        name: 'Developer',
        description: 'Develops',
        backend: { wrapper: 'a2a-fake', authMode: 'apiKey' },
      },
      baseConfig: { json: s.json, root: s.root },
      workspace: { mode: 'shared', key: 'run_1' },
      assignment: { runId: 'run_1' },
    } as unknown as SpawnSpec);
  return { bundles, start, errors };
}

const jsonOf = (b: SpawnBundle) => {
  if (!b.baseConfig || !('json' in b.baseConfig)) throw new Error('no config');
  return b.baseConfig;
};

describe('an agent with files, on a runner', () => {
  it.each(['client', 'hosted'] as const)(
    'sends them in the bundle to a %s runner',
    async (kind) => {
      const { bundles, start } = await runner({ kind });
      const s = source();
      await start(s);
      const base = jsonOf(bundles[0]!.bundle);
      expect(base.json['memory']).toMatchObject({
        instructions: './agent-files/instructions/instructions.md',
      });
      expect(text(base.files![0])).toBe('Write the smallest change.');
      expect(JSON.stringify(bundles[0]!.bundle)).not.toContain('krama agent files');
    },
  );

  it('asks again on a person’s machine when an instruction changed, and only then', async () => {
    const { bundles, start } = await runner();
    await start(source());
    await start(source());
    await start(source('Write whatever you like.'));
    const [first, moved, changed] = bundles.map((b) => b.digest);
    expect(moved).toBe(first);
    expect(changed).not.toBe(first);
  });

  it('leaves them where they are for a runner in this process', async () => {
    const { bundles, start } = await runner({ kind: 'inprocess', features: [] });
    const s = source();
    await start(s);
    expect(bundles[0]!.bundle.baseConfig).toEqual({ json: s.json });
  });

  it('does not start the agent on a runner that cannot receive them, and says why', async () => {
    for (const [kind, what] of [
      [
        'client',
        'the runner on that machine is too old to receive them. Update Krama on that machine',
      ],
      ['hosted', 'the sandbox image of this server is too old to receive them. An administrator'],
    ] as const) {
      const { bundles, start } = await runner({ kind, features: [] });
      const e = (await start(source()).catch((x: unknown) => x)) as RemoteAgentError;
      expect(e).toBeInstanceOf(RemoteAgentError);
      expect(e.message).toContain(`Developer has instruction or skill files, and ${what}`);
      expect(bundles).toHaveLength(0);
    }
  });

  it('does not start the agent when a file cannot be sent', async () => {
    const { bundles, start } = await runner();
    const s = source();
    rmSync(join(s.root, 'instructions.md'));
    await expect(start(s)).rejects.toThrow(
      /Developer cannot start on another machine\. "instructions\.md" is missing/,
    );
    expect(bundles).toHaveLength(0);
  });

  it('keeps where this server has the source out of what a run shows, and in its own log', async () => {
    const { start, errors } = await runner();
    const s = source();
    rmSync(s.checkout, { recursive: true });
    const e = (await start(s).catch((x: unknown) => x)) as Error;
    expect(e.message).toBe(
      'Developer cannot start on another machine. This server could not read its instruction and skill files.',
    );
    expect(String(errors[0])).toContain('ENOENT');
  });
});

describe('the bundles the hub holds', () => {
  it('lets go of the ones used longest ago before they fill the memory', async () => {
    const hub = new RunnerHub();
    const link: RunnerLink = new RunnerLink({
      connect: memoryConnector((t) =>
        hub.accept(t, { orgId: 'org_a', runnerId: 'rnr_x', kind: 'client' }),
      ),
      runner: { id: 'rnr_x', kind: 'client', version: '1.0.0' },
      capabilities: {
        os: { platform: 'linux', arch: 'x64' },
        backends: [],
        labels: [],
        capacity: { maxAgents: 4, runningAgents: 0 },
      },
    });
    links.push(link);
    await link.start();
    const put = (n: number) => hub.putBundle(Buffer.alloc(60 * 1024 * 1024, n), 'rnr_x');
    const held = (digest: `sha256:${string}`) =>
      link.request('bundle.fetch', { digest, maxBytes: 1 }).then(
        () => true,
        () => false,
      );
    const [a, b, c, d] = [put(1), put(2), put(3), put(4)];
    expect(await held(a)).toBe(true); // used again, so `b` is now the oldest
    const e = put(5);
    expect(await Promise.all([a, b, c, d, e].map(held))).toEqual([true, false, true, true, true]);
  });
});
