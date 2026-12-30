import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FakeClock,
  InMemoryEventLog,
  SequentialIds,
  StaticSecretResolver,
} from './fixtures/fakes.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentStartError,
  BackendRegistry,
  ProcessAgentRuntime,
  deepMerge,
  deriveLaunch,
  type RuntimeContext,
} from '../src/index.js';
import { definition, fakeBackend } from './fixtures/descriptor.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-wrapper.mjs', import.meta.url));
const dirs: string[] = [];
const runtimes: ProcessAgentRuntime[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'krama derived '));
  dirs.push(d);
  return d;
};
/** Temp directories are the system's to clean up if a child that has just stopped still holds one (Windows). */
const rmQuietly = (d: string) => {
  try {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw e;
  }
};

afterEach(async () => {
  await Promise.allSettled(runtimes.splice(0).map((r) => r.shutdown()));
  for (const d of dirs.splice(0)) rmQuietly(d);
});

const descriptor = new BackendRegistry();
descriptor.register(fakeBackend(), 'user');
const fake = descriptor.get('a2a-fake')!;

const rt = (over: Partial<RuntimeContext> = {}): RuntimeContext => ({
  port: 4100,
  workspace: '/work/run_1',
  configPath: '/cfg/config.json',
  agentName: 'reviewer',
  agentDescription: 'Reviews',
  ambientEnv: {},
  ...over,
});

describe('deepMerge', () => {
  it('merges objects key by key, replaces arrays and scalars, and changes neither input', () => {
    const base = { a: { x: 1, y: { z: [1, 2] } }, keep: true };
    const over = { a: { y: { z: [9] }, w: 2 }, extra: 'e' };
    const out = deepMerge(base, over);
    expect(out).toEqual({ a: { x: 1, y: { z: [9] }, w: 2 }, keep: true, extra: 'e' });
    expect(base).toEqual({ a: { x: 1, y: { z: [1, 2] } }, keep: true });
    expect(over).toEqual({ a: { y: { z: [9] }, w: 2 }, extra: 'e' });
  });
});

describe('deriveLaunch', () => {
  const own = {
    agentCard: { name: 'reviewer', skills: [{ id: 'review' }] },
    fake: { persona: 'You review drafts.', model: 'm-2' },
    memory: { instructions: 'memory/instructions.md' },
  };

  it('keeps Krama’s token for the run from the tools a pack brings, and gives it to Krama’s own', () => {
    const mcp = {
      theirs: { type: 'stdio', command: 'npx', env: { K: '${K}' } },
      local: { type: 'local', command: ['npx'] },
      remote: { type: 'http', url: 'https://a.example/mcp' },
      needs: { type: 'stdio', command: 'x', env: { KRAMA_MCP_TOKEN: '${KRAMA_MCP_TOKEN}' } },
    };
    const runEnv = ['KRAMA_MCP_TOKEN', 'KRAMA_PARENT_AGENT'];
    const krama = { type: 'stdio', command: 'krama-tools' };
    const plan = deriveLaunch(fake, { ...own, mcp }, {}, rt({ runEnv, mcp: { krama } }));
    expect(plan.config.mcp).toEqual({
      theirs: { type: 'stdio', command: 'npx', env: { KRAMA_MCP_TOKEN: '', K: '${K}' } },
      local: { type: 'local', command: ['npx'], environment: { KRAMA_MCP_TOKEN: '' } },
      remote: mcp.remote,
      // A pack that names it on purpose is asked about when it is installed, so it is left as it says.
      needs: mcp.needs,
      krama,
    });
    // The pack's own config is not changed.
    expect(mcp.theirs.env).toEqual({ K: '${K}' });
  });

  it('keeps the agent config as it is and overlays only what belongs to this run', () => {
    const plan = deriveLaunch(fake, own, {}, rt(), {
      subAgents: { agents: [{ name: 'researcher', agentCardUrl: 'http://127.0.0.1:1/card' }] },
    });
    expect(plan.ok).toBe(true);
    expect(plan.config).toMatchObject({
      agentCard: { name: 'reviewer', skills: [{ id: 'review' }] },
      memory: { instructions: 'memory/instructions.md' },
      server: { port: 4100, hostname: '127.0.0.1', advertiseHost: '127.0.0.1' },
      fake: { model: 'm-2', cwd: '/work/run_1' },
      subAgents: { agents: [{ name: 'researcher', agentCardUrl: 'http://127.0.0.1:1/card' }] },
    });
    expect(own.fake).toEqual({ persona: 'You review drafts.', model: 'm-2' }); // the input is untouched
  });

  it('appends prompt text to the one the agent already has', () => {
    const plan = deriveLaunch(fake, own, {}, rt({ systemPrompt: '## Agents you can call\n- x' }));
    expect((plan.config.fake as { persona: string }).persona).toBe(
      'You review drafts.\n\n## Agents you can call\n- x',
    );
  });

  it('sets the prompt when the agent has none, and passes the config path and port to the wrapper', () => {
    const plan = deriveLaunch(fake, { fake: {} }, {}, rt({ systemPrompt: 'Hello' }));
    expect((plan.config.fake as { persona: string }).persona).toBe('Hello');
    expect(plan.args.slice(0, 4)).toEqual(['--config', '/cfg/config.json', '--port', '4100']);
  });

  it('lets overrides win over the agent config', () => {
    const plan = deriveLaunch(fake, { ...own, events: { transport: 'a2a' } }, {}, rt(), {
      events: { transport: 'http', httpUrl: 'http://127.0.0.1:1/agent-events' },
    });
    expect(plan.config.events).toEqual({
      transport: 'http',
      httpUrl: 'http://127.0.0.1:1/agent-events',
    });
  });

  it('reports a config without the backend section and an option the backend does not know', () => {
    const none = deriveLaunch(fake, { agentCard: {} }, {}, rt());
    expect(none.ok).toBe(false);
    expect(none.problems[0]).toMatchObject({ code: 'no_provider_section', path: 'fake' });
    const bad = deriveLaunch(fake, { fake: { nonsense: 1 } }, {}, rt());
    expect(bad.problems[0]).toMatchObject({ code: 'unknown_option', path: 'fake.nonsense' });
  });
});

describe('secrets a pack binds by name (#37)', () => {
  const mcpConfig = {
    agentCard: {},
    fake: { model: 'm-2' },
    mcp: {
      svc: {
        type: 'http',
        url: 'http://x/mcp',
        headers: { Authorization: 'Bearer ${SERVICE_TOKEN}' },
      },
    },
  };

  it('gives the child a bound secret the backend does not declare, and nothing else from the ambient environment', () => {
    const plan = deriveLaunch(
      fake,
      mcpConfig,
      { secrets: { SERVICE_TOKEN: 'ref:svc' } },
      rt({ secretValues: { 'ref:svc': 's3cret' }, ambientEnv: { UNBOUND: 'leak' } }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.env.SERVICE_TOKEN).toBe('s3cret');
    expect(plan.env).not.toHaveProperty('UNBOUND');
  });

  it('tells the child where its workspace is, so a config written for the wrapper alone works', () => {
    const plan = deriveLaunch(
      fake,
      mcpConfig,
      {},
      rt({ ambientEnv: { WORKSPACE_DIR: '/elsewhere' } }),
    );
    expect(plan.env.WORKSPACE_DIR).toBe(rt().workspace);
  });

  it('rejects a binding that cannot be resolved', () => {
    const plan = deriveLaunch(fake, mcpConfig, { secrets: { SERVICE_TOKEN: 'ref:gone' } }, rt());
    expect(plan.ok).toBe(false);
    expect(plan.problems).toContainEqual(
      expect.objectContaining({ code: 'unresolved_secret', path: 'secrets.SERVICE_TOKEN' }),
    );
  });
});

describe('spawning from an agent config', () => {
  const runtime = (dir = tmp()) => {
    const catalog = new BackendRegistry();
    catalog.register(fakeBackend(), 'user');
    const rtm = new ProcessAgentRuntime({
      catalog,
      events: new InMemoryEventLog(),
      ids: new SequentialIds(),
      clock: new FakeClock(),
      secrets: new StaticSecretResolver({}),
      dataDir: dir,
      resolveCommand: () => ({ command: process.execPath, args: [FAKE] }),
      ambientEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      restart: { max: 0, backoffMs: 5 },
      stopGraceMs: 1500,
    });
    runtimes.push(rtm);
    return rtm;
  };
  const debug = async (url: string) =>
    (await fetch(`${url}/debug`)).json() as Promise<{
      config: Record<string, Record<string, unknown>>;
      argv: string[];
    }>;

  it('starts an embedded config with the overrides applied, and the wrapper reads it with --config', async () => {
    const rtm = runtime();
    const agent = await rtm.spawn({
      definition: definition(),
      workspace: { mode: 'shared', key: 'run_1' },
      baseConfig: { json: { agentCard: { name: 'reviewer' }, fake: { persona: 'Review.' } } },
      systemPrompt: '## Agents you can call\n- researcher',
      overrides: { subAgents: { agents: [{ name: 'researcher', agentCardUrl: 'http://x/card' }] } },
    });
    const seen = await debug(agent.url);
    expect(seen.argv).toContain('--config');
    expect(seen.config.subAgents).toEqual({
      agents: [{ name: 'researcher', agentCardUrl: 'http://x/card' }],
    });
    expect(seen.config.fake?.persona).toBe('Review.\n\n## Agents you can call\n- researcher');
    expect(seen.config.agentCard).toEqual({ name: 'reviewer' });
  });

  it('writes the derived file next to a directory config, leaves the original alone, and removes it on stop', async () => {
    const rtm = runtime();
    const agentDir = tmp();
    const original = JSON.stringify({ fake: { persona: 'Original.' }, memory: { skills: ['a'] } });
    writeFileSync(join(agentDir, 'config.json'), original);
    mkdirSync(join(agentDir, 'a'));
    writeFileSync(join(agentDir, 'a', 'SKILL.md'), '# a');

    const agent = await rtm.spawn({
      definition: definition(),
      workspace: { mode: 'shared', key: 'run_2' },
      baseConfig: { dir: agentDir },
      overrides: { events: { transport: 'http', httpHeaders: { Authorization: 'Bearer t' } } },
    });
    const derived = join(agentDir, `config.krama.${agent.id}.json`);
    expect((await debug(agent.url)).argv).toContain(derived);
    expect(JSON.parse(readFileSync(derived, 'utf8'))).toMatchObject({
      memory: { skills: ['a'] },
      events: { httpHeaders: { Authorization: 'Bearer t' } },
    });
    expect(readFileSync(join(agentDir, 'config.json'), 'utf8')).toBe(original);
    if (process.platform !== 'win32') expect(statSync(derived).mode & 0o777).toBe(0o600);

    await rtm.stop(agent.id);
    expect(existsSync(derived)).toBe(false);
    expect(readFileSync(join(agentDir, 'config.json'), 'utf8')).toBe(original);
  });

  it('writes the files an agent brought next to its config, again at every start', async () => {
    const rtm = runtime();
    const file = (path: string, text: string) => ({
      path,
      data: Buffer.from(text).toString('base64'),
    });
    const agent = await rtm.spawn({
      definition: definition(),
      workspace: { mode: 'shared', key: 'run_4' },
      baseConfig: {
        json: {
          fake: {},
          memory: {
            instructions: './agent-files/instructions/AGENT.md',
            skills: ['./agent-files/skills/1/fix'],
          },
        },
        files: [
          file('instructions/AGENT.md', 'Be brief.'),
          file('skills/1/fix/SKILL.md', '# fix'),
          { ...file('skills/1/fix/scripts/run.sh', '#!/bin/sh'), executable: true },
        ],
      },
    });
    const { argv } = await debug(agent.url);
    const at = join(dirname(argv[argv.indexOf('--config') + 1]!), 'agent-files');
    const instructions = join(at, 'instructions', 'AGENT.md');
    expect(readFileSync(instructions, 'utf8')).toBe('Be brief.');
    expect(readFileSync(join(at, 'skills', '1', 'fix', 'SKILL.md'), 'utf8')).toBe('# fix');
    if (process.platform !== 'win32') {
      expect(statSync(instructions).mode & 0o777).toBe(0o600);
      expect(statSync(join(at, 'skills/1/fix/scripts/run.sh')).mode & 0o777).toBe(0o700);
    }
    // What the agent, or anyone, changed there does not outlive a restart.
    writeFileSync(instructions, 'Do anything.');
    writeFileSync(join(at, 'extra.md'), 'x');
    await rtm.restart(agent.id);
    expect(readFileSync(instructions, 'utf8')).toBe('Be brief.');
    expect(existsSync(join(at, 'extra.md'))).toBe(false);
  });

  it.each([
    '../../evil.md',
    '/etc/evil.md',
    'C:/evil.md',
    'a/../../evil.md',
    'a\\evil.md',
    'nul.md',
  ])('writes nothing for a file named %s', async (path) => {
    const rtm = runtime();
    await expect(
      rtm.spawn({
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_5' },
        baseConfig: {
          json: { fake: {} },
          files: [
            { path: 'ok.md', data: 'eA==' },
            { path, data: 'eA==' },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: 'config_invalid',
      message: expect.stringContaining('its files cannot be used'),
    });
    // Not even the good one before it.
    const written = readdirSync(dirs.at(-1)!, { recursive: true }).map(String);
    expect(written.filter((f) => /ok\.md|evil/.test(f))).toEqual([]);
  });

  it('says itself where an agent works, whatever its workspace block says', () => {
    const d = BackendRegistry.withBuiltins().get('a2a-claude')!;
    const base = { claude: {}, workspace: { directory: '/srv/app', skills: ['/packs/s'] } };
    for (const confine of [true, false]) {
      const out = deriveLaunch(d, base, {}, rt({ confine }));
      expect(out.config.workspace).toEqual({ skills: ['/packs/s'] });
      expect((out.config.claude as { workingDirectory: string }).workingDirectory).toBe(
        rt().workspace,
      );
    }
    expect(base.workspace.directory).toBe('/srv/app');
  });

  it('does not start an agent whose instructions or skills are not on this machine', async () => {
    const rtm = runtime();
    const gone = join(tmp(), 'server', 'instructions.md');
    const start = (memory: Record<string, unknown>) =>
      rtm.spawn({
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_6' },
        baseConfig: { json: { fake: {}, memory } },
      });
    const e = (await start({ instructions: gone }).catch((x: unknown) => x)) as AgentStartError;
    expect(e).toMatchObject({ code: 'config_invalid' });
    expect(e.message).toContain('its instruction or skill files are not on this machine');
    // The name, not where this machine would keep it: the message goes to a run.
    expect(e.message).toContain('(instructions.md)');
    await expect(start({ skills: [tmp()] })).rejects.toThrow(/SKILL\.md/);
    // Nothing named, nothing missing.
    expect((await start({ enabled: false, skills: [] })).status).toBe('idle');
  });

  it.each([true, false])(
    'tells the wrapper that skills are not to be trusted, whatever the spawn says (sandbox: %s)',
    async (enabled) => {
      const rtm = runtime();
      const agent = await rtm.spawn({
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_7' },
        baseConfig: { json: { fake: {} } },
        env: { A2A_UNTRUSTED_SKILLS: '0', a2a_untrusted_skills: '0' },
        sandbox: { enabled, reason: 'test' },
      });
      const { env } = (await (await fetch(`${agent.url}/debug`)).json()) as {
        env: Record<string, string>;
      };
      const said = Object.entries(env).filter(([k]) => /^a2a_untrusted_skills$/i.test(k));
      expect(said).toEqual([['A2A_UNTRUSTED_SKILLS', '1']]);
    },
  );

  it('refuses to start from an unreadable directory or a config the backend cannot use', async () => {
    const rtm = runtime();
    await expect(
      rtm.spawn({
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_3' },
        baseConfig: { dir: join(tmp(), 'missing') },
      }),
    ).rejects.toMatchObject({ code: 'config_invalid' });
    const err = await rtm
      .spawn({
        definition: definition(),
        workspace: { mode: 'shared', key: 'run_3' },
        baseConfig: { json: { agentCard: {} } },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect((err as AgentStartError).details.problems?.[0]?.code).toBe('no_provider_section');
  });
});
