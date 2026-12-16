import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackendRegistry,
  ProcessAgentRuntime,
  deriveLaunch,
  type RuntimeContext,
  type RuntimeSpawnSpec,
} from '../src/index.js';
import { unconfine } from '../src/confinement.js';
import {
  FakeClock,
  InMemoryEventLog,
  SequentialIds,
  StaticSecretResolver,
} from './fixtures/fakes.js';
import { definition, fakeBackend } from './fixtures/descriptor.js';

const registry = BackendRegistry.withBuiltins();
const rt: RuntimeContext = {
  port: 41001,
  workspace: '/runs/r1/shared',
  tmpDir: '/runs/r1/tmp',
  configPath: '/agents/a1/config.json',
  agentName: 'worker',
  agentDescription: 'test',
  confine: false,
};
const off = (id: string, base: Record<string, unknown>) =>
  deriveLaunch(registry.get(id)!, base, {}, rt);

describe('an agent that runs without the sandbox', () => {
  it('pre-approves shell and file tools for Claude, which denies them headless otherwise', () => {
    const out = off('a2a-claude', { claude: {} });
    const tools = (out.config.claude as { allowedTools: string[] }).allowedTools;
    expect(tools).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'Write', 'Edit']));
    expect(out.config.claude).not.toHaveProperty('dangerouslyAllowBypassPermissions');
    expect(out.files).toEqual([]);
  });

  it('keeps the MCP servers Krama pre-approved and leaves out what the pack disallows', () => {
    const c = unconfine('claude', {
      claude: { allowedTools: ['mcp__krama'], disallowedTools: ['WebFetch'] },
    });
    const tools = (c.claude as { allowedTools: string[] }).allowedTools;
    expect(tools).toContain('mcp__krama');
    expect(tools).toContain('Bash');
    expect(tools).not.toContain('WebFetch');
  });

  it.each([
    ['its own pre-approved tools', { allowedTools: ['Bash(git:*)'] }],
    ['plan mode', { permissionMode: 'plan' }],
    ['dontAsk', { permissionMode: 'dontAsk' }],
    ['bypassPermissions', { permissionMode: 'bypassPermissions' }],
  ])('leaves a Claude agent with %s as the pack wrote it', (_name, claude) => {
    expect(unconfine('claude', { claude }).claude).toEqual(claude);
  });

  it('gives Codex full access unless the pack chose a sandbox mode of its own', () => {
    expect(off('a2a-codex', { codex: {} }).config.codex).toMatchObject({
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      networkAccessEnabled: true,
    });
    expect(off('a2a-codex', { codex: { sandboxMode: 'read-only' } }).config.codex).toEqual({
      sandboxMode: 'read-only',
      workingDirectory: '/runs/r1/shared',
      skipGitRepoCheck: true,
    });
  });

  it('starts Copilot with no preload', () => {
    const out = off('a2a-copilot', { copilot: {} });
    expect(out.files).toEqual([]);
    expect(out.env).not.toHaveProperty('NODE_OPTIONS');
    expect(out.env).not.toHaveProperty('KRAMA_CONFINE_WORKSPACE');
  });
});

describe('the sandbox decision of a spawn', () => {
  const dirs: string[] = [];
  const runtimes: ProcessAgentRuntime[] = [];
  afterEach(async () => {
    await Promise.allSettled(runtimes.splice(0).map((r) => r.shutdown()));
    for (const d of dirs.splice(0))
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* a child that has just stopped can still hold it on Windows */
      }
  });

  const start = async (env: Record<string, string>, spec: Partial<RuntimeSpawnSpec>) => {
    const dir = mkdtempSync(join(tmpdir(), 'krama sandbox '));
    dirs.push(dir);
    const catalog = new BackendRegistry();
    catalog.register(fakeBackend(), 'user');
    const events = new InMemoryEventLog();
    const runtime = new ProcessAgentRuntime({
      catalog,
      events,
      ids: new SequentialIds(),
      clock: new FakeClock(),
      secrets: new StaticSecretResolver({ 'fake-secret': 'x' }),
      dataDir: dir,
      resolveCommand: () => ({
        command: process.execPath,
        args: [fileURLToPath(new URL('./fixtures/fake-wrapper.mjs', import.meta.url))],
      }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
      restart: { max: 0, backoffMs: 5 },
      stopGraceMs: 1500,
    });
    runtimes.push(runtime);
    const agent = await runtime.spawn({
      definition: definition(),
      workspace: { mode: 'isolated', key: 'run_1' },
      ...spec,
    });
    const spawned = (await events.read()).find((e) => e.type === 'agent.spawned');
    return {
      agent,
      event: spawned!.data as Record<string, unknown>,
      log: runtime.logTail(agent.id),
    };
  };

  it('is on when nothing was said', async () => {
    const r = await start({}, {});
    expect(r.agent.sandbox?.enabled).toBe(true);
    expect(r.event.sandbox).toMatchObject({ enabled: true });
  });

  it('is what the spawn says, on the agent, in agent.spawned and in its log', async () => {
    const sandbox = { enabled: false, reason: 'The sandbox of this pack is set to Off.' };
    const r = await start({}, { sandbox });
    expect(r.agent.sandbox).toEqual(sandbox);
    expect(r.event.sandbox).toEqual(sandbox);
    expect(r.log).toContain('Krama: sandbox off. The sandbox of this pack is set to Off.');
  });

  it('is off with KRAMA_AGENT_CONFINEMENT=off, whatever the spawn says', async () => {
    const r = await start(
      { KRAMA_AGENT_CONFINEMENT: 'off' },
      { sandbox: { enabled: true, reason: 'on' } },
    );
    expect(r.agent.sandbox).toEqual({
      enabled: false,
      reason: 'KRAMA_AGENT_CONFINEMENT=off is set on the machine that runs this agent.',
    });
  });
});
