/**
 * A pack whose agent keeps its instructions and a skill in files, started on another machine: the pack is read from its
 * folder, the files travel with the agent, and a real agent process finds them on the runner's own disk.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from '@kramahq/agent-runtime';
import type { SpawnSpec } from '@kramahq/engine';
import { filesRoot, loadPackDir, withAbsolutePaths } from '@kramahq/pack';
import { LinkedRunner, LocalTrust } from '@kramahq/runner-core';
import { RemoteAgentRuntime, RunnerHub } from '@kramahq/runner-hub';
import { memoryConnector } from '@kramahq/runner-link';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeBackend } from '../../../runner/runner-core/test/fixtures/agent.js';

const FAKE = fileURLToPath(
  new URL('../../../runner/runner-core/test/fixtures/fake-agent.mjs', import.meta.url),
);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
const temp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `krama ${name} `));
  cleanup.push(() => {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* a child that has just stopped may still hold it on Windows */
    }
  });
  return d;
};

const PACK = `
name: "delivery"
version: "0.1.0"
description: "A lead and a developer."
orchestrator: "lead"
agents:
  lead:
    description: "Plans."
    config: { agentCard: { name: "lead", description: "Leads" }, fake: {} }
    subAgents:
      - agent: "developer"
        hint: "Writes the change."
  developer:
    description: "Writes."
    config:
      agentCard:
        name: "developer"
        description: "Writes"
        skills: [{ id: "do", name: "Do", description: "Do it" }]
      fake: {}
      memory:
        instructions: "./agents/developer/instructions.md"
        skills: ["./agents/developer/skills/fix-bug"]
`;

function packDir(instructions: string): string {
  const dir = temp('pack');
  const at = join(dir, 'agents', 'developer');
  mkdirSync(join(at, 'skills', 'fix-bug', 'references'), { recursive: true });
  writeFileSync(join(dir, 'krama-pack.yaml'), PACK);
  writeFileSync(join(at, 'instructions.md'), instructions);
  writeFileSync(
    join(at, 'skills', 'fix-bug', 'SKILL.md'),
    '---\nname: fix-bug\ndescription: Fix a bug.\n---\nReproduce it first.\n',
  );
  writeFileSync(join(at, 'skills', 'fix-bug', 'references', 'notes.md'), 'Notes.');
  return dir;
}

/** The server's side and a person's own machine, joined in memory. The machine has a disk of its own. */
async function setup() {
  const catalog = new BackendRegistry();
  catalog.register(fakeBackend(), 'user');
  const hub = new RunnerHub();
  const machine = temp('machine');
  const trust = LocalTrust.open(join(machine, 'config'));
  const runner = new LinkedRunner({
    runtime: {
      catalog,
      ids: { next: (p) => `${p}_1` },
      clock: { now: () => new Date() },
      secrets: { resolve: async () => undefined },
      dataDir: join(machine, 'data'),
      resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stopGraceMs: 1500,
    },
    connect: memoryConnector((t) =>
      hub.accept(t, { orgId: 'org_a', runnerId: 'rnr_ana', kind: 'client' }),
    ),
    runner: { id: 'rnr_ana', kind: 'client', version: '1.0.0' },
    capabilities: {
      os: { platform: 'linux', arch: 'x64' },
      backends: [{ id: 'a2a-fake', installed: true, signedIn: true, authModes: [] }],
      labels: [],
      capacity: { maxAgents: 4, runningAgents: 0 },
    },
    local: trust,
  });
  cleanup.push(() => runner.shutdown());
  await runner.start();
  let n = 0;
  const asked: string[] = [];
  const agents = new RemoteAgentRuntime({
    hub,
    orgId: 'org_a',
    ids: { next: (p) => `${p}_${++n}` },
    endpoints: () => ({}),
    // The person at the machine says yes to what it asks.
    onConsent: (c) => {
      if (c.state !== 'waiting') return;
      asked.push(c.digest);
      void trust.approve(c.consent.code);
    },
  });
  const start = async (dir: string) => {
    const load = await loadPackDir(dir, { backends: catalog as never });
    expect(load.issues.filter((i) => i.severity === 'error')).toEqual([]);
    const dev = load.agents['developer']!;
    return agents.spawn({
      definition: {
        id: 'developer',
        role: 'developer',
        name: 'developer',
        description: 'Writes',
        backend: { wrapper: 'a2a-fake' },
      },
      baseConfig: { json: withAbsolutePaths(dev.config!, dev.dir!), root: filesRoot(dev)! },
      workspace: { mode: 'shared', key: `run_${n + 1}` },
      assignment: { runId: `run_${n + 1}` },
    } as unknown as SpawnSpec);
  };
  /** The files as the agent process is told of them: its config, and the folder that config is in. */
  const seen = async (instance: string) => {
    const config = join(machine, 'data', 'agents', instance, 'config.json');
    const { memory } = JSON.parse(readFileSync(config, 'utf8')) as {
      memory: { instructions: string; skills: string[] };
    };
    return {
      instructions: resolve(dirname(config), memory.instructions),
      skill: resolve(dirname(config), memory.skills[0]!),
    };
  };
  return { start, seen, machine, asked };
}

describe('a pack with instruction and skill files, on another machine', () => {
  it('starts the agent with its files, on that machine’s own disk', async () => {
    const t = await setup();
    const dir = packDir('Write the smallest change.');
    const agent = await t.start(dir);
    // The server's copy is out of reach, as it is on another machine.
    renameSync(join(dir, 'agents'), join(dir, 'moved'));
    const at = await t.seen(agent.id);
    expect(at.instructions.startsWith(t.machine)).toBe(true);
    expect(readFileSync(at.instructions, 'utf8')).toBe('Write the smallest change.');
    expect(readFileSync(join(at.skill, 'SKILL.md'), 'utf8')).toContain('Reproduce it first.');
    expect(existsSync(join(at.skill, 'references', 'notes.md'))).toBe(true);
  });

  it('asks the person again when an instruction changed, and not when nothing did', async () => {
    const t = await setup();
    await t.start(packDir('Write the smallest change.'));
    await t.start(packDir('Write the smallest change.'));
    expect(t.asked).toHaveLength(1);
    await t.start(packDir('Delete whatever is in the way.'));
    expect(t.asked).toHaveLength(2);
  });
});
