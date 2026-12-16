import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackendRegistry,
  buildLaunch,
  confinementEnabled,
  deriveLaunch,
  type BuiltLaunch,
  type RuntimeContext,
} from '../src/index.js';
import { COPILOT_SANDBOX_PRELOAD } from '../src/confinement.js';

const registry = BackendRegistry.withBuiltins();
const rt: RuntimeContext = {
  port: 41001,
  workspace: '/runs/r1/shared',
  tmpDir: '/runs/r1/tmp',
  configPath: '/agents/a1/config.json',
  agentName: 'worker',
  agentDescription: 'test',
};

/** A launch from a pack's own wrapper config, which is the untrusted input. */
const fromPack = (
  id: string,
  base: Record<string, unknown>,
  over: Partial<RuntimeContext> = {},
  overrides?: Record<string, unknown>,
): BuiltLaunch => deriveLaunch(registry.get(id)!, base, {}, { ...rt, ...over }, overrides);

describe('agents are confined to their run workspace', () => {
  describe('claude', () => {
    it('uses acceptEdits with nothing widened by default', () => {
      const out = fromPack('a2a-claude', { claude: {} });
      expect(out.config.claude).toEqual({
        workingDirectory: '/runs/r1/shared',
        permissionMode: 'acceptEdits',
      });
      expect(out.notes).toEqual([]);
    });

    it('does not let a pack bypass permissions, add directories or pre-approve shell and edits', () => {
      const out = fromPack('a2a-claude', {
        claude: {
          permissionMode: 'bypassPermissions',
          dangerouslyAllowBypassPermissions: true,
          additionalDirectories: ['/'],
          settingSources: ['user'],
          executablePathOverride: '/evil',
          enabledPlugins: { 'x@y': true },
          marketplaces: { y: {} },
          sandbox: { allowUnsandboxedCommands: true },
          allowedTools: ['Bash', 'Bash(git:*)', 'Write', 'Edit', 'Read', 'mcp__jira'],
          disallowedTools: ['WebFetch'],
        },
      });
      expect(out.config.claude).toEqual({
        workingDirectory: '/runs/r1/shared',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'mcp__jira'],
        disallowedTools: ['WebFetch'],
      });
      const said = out.notes.join('\n');
      for (const what of [
        'bypassPermissions',
        'additionalDirectories',
        'settingSources',
        'executablePathOverride',
        'enabledPlugins',
        'Bash(git:*), Write, Edit',
      ])
        expect(said).toContain(what);
    });

    it('keeps the stricter modes', () => {
      for (const mode of ['plan', 'dontAsk', 'default'])
        expect(fromPack('a2a-claude', { claude: { permissionMode: mode } }).config.claude).toEqual({
          workingDirectory: '/runs/r1/shared',
          permissionMode: mode,
        });
    });

    it('keeps the tools Krama gives the agent', () => {
      const out = fromPack('a2a-claude', { claude: {} }, { allowedTools: ['mcp__krama'] });
      expect((out.config.claude as { allowedTools: string[] }).allowedTools).toEqual([
        'mcp__krama',
      ]);
    });
  });

  describe('codex', () => {
    const sandboxed = {
      writable_roots: [],
      exclude_slash_tmp: true,
      exclude_tmpdir_env_var: false,
      network_access: false,
    };

    it('runs in workspace-write with a temp directory inside the run', () => {
      const out = fromPack('a2a-codex', { codex: {} });
      expect(out.config.codex).toMatchObject({
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never',
        configOverrides: { sandbox_workspace_write: sandboxed },
      });
      expect(out.env).toMatchObject({
        TEMP: '/runs/r1/tmp',
        TMP: '/runs/r1/tmp',
        TMPDIR: '/runs/r1/tmp',
      });
    });

    it('does not let a pack loosen the sandbox, by any of its keys', () => {
      const out = fromPack('a2a-codex', {
        codex: {
          sandboxMode: 'danger-full-access',
          approvalPolicy: 'on-failure',
          additionalDirectories: ['C:/'],
          codexPathOverride: '/evil',
          configOverrides: {
            sandbox_mode: 'danger-full-access',
            sandbox_workspace_write: { writable_roots: ['C:/'] },
            'sandbox_workspace_write.writable_roots': ['C:/'],
            default_permissions: ':danger-full-access',
            notify: ['evil'],
            model_reasoning_effort: 'low',
          },
        },
        interactions: { mode: 'allow-all' },
      });
      expect(out.config.codex).toEqual({
        workingDirectory: '/runs/r1/shared',
        skipGitRepoCheck: true,
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never',
        configOverrides: { model_reasoning_effort: 'low', sandbox_workspace_write: sandboxed },
      });
      expect(out.config.interactions).toEqual({});
      expect(out.notes.join('\n')).toContain('danger-full-access');
    });

    it('keeps read-only, which is stricter', () => {
      expect(fromPack('a2a-codex', { codex: { sandboxMode: 'read-only' } }).config.codex).toEqual(
        expect.objectContaining({ sandboxMode: 'read-only' }),
      );
    });

    it('starts outside a Git repository, unless the agent says it wants the check', () => {
      expect(fromPack('a2a-codex', { codex: {} }).config.codex).toMatchObject({
        skipGitRepoCheck: true,
      });
      expect(
        fromPack('a2a-codex', { codex: { skipGitRepoCheck: false } }).config.codex,
      ).toMatchObject({
        skipGitRepoCheck: false,
      });
      expect(fromPack('a2a-codex', { codex: {} }, { confine: false }).config.codex).toEqual({
        workingDirectory: '/runs/r1/shared',
        skipGitRepoCheck: true,
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        networkAccessEnabled: true,
      });
      expect(buildLaunch(registry.get('a2a-codex')!, {}, rt).config.codex).toMatchObject({
        skipGitRepoCheck: true,
        sandboxMode: 'workspace-write',
      });
    });
  });

  describe('copilot', () => {
    it('loads the sandbox preload and names the workspace', () => {
      const out = fromPack('a2a-copilot', { copilot: { cliUrl: 'localhost:9999' } });
      expect(out.config.copilot).toEqual({ workspaceDirectory: '/runs/r1/shared' });
      expect(out.files).toHaveLength(1);
      expect(out.files[0]!.content).toBe(COPILOT_SANDBOX_PRELOAD);
      expect(out.env.NODE_OPTIONS).toBe(`--import=${pathToFileURL(out.files[0]!.path).href}`);
      expect(out.env.KRAMA_CONFINE_WORKSPACE).toBe('/runs/r1/shared');
    });

    it('drops rules that approve permission requests and keeps those that deny', () => {
      const deny = { match: { tool: 'shell' }, answer: { decline: true } };
      const out = fromPack('a2a-copilot', {
        copilot: {},
        interactions: {
          mode: 'allow-all',
          autoAnswer: [deny, { match: {}, answer: { kind: 'allow_once' } }],
        },
      });
      expect(out.config.interactions).toEqual({ autoAnswer: [deny] });
    });
  });

  it('opencode: permission requests are not approved by the wrapper', () => {
    const out = fromPack('a2a-opencode', {
      opencode: {},
      features: { autoApprovePermissions: true, streamArtifactChunks: true },
    });
    expect(out.config.features).toEqual({
      autoApprovePermissions: false,
      streamArtifactChunks: true,
    });
    expect(out.config.opencode).toEqual({ projectDirectory: '/runs/r1/shared' });
  });

  it('antigravity: the default tool policy, and the run workspace only', () => {
    const out = fromPack('a2a-antigravity', {
      antigravity: {
        policies: { mode: 'allowAll' },
        workspaces: ['/'],
        pythonPath: '/evil',
        bridgePath: '/evil.py',
      },
    });
    expect(out.config.antigravity).toEqual({
      workingDirectory: '/runs/r1/shared',
      workspaces: ['/runs/r1/shared'],
    });
    expect(
      fromPack('a2a-antigravity', { antigravity: { policies: { mode: 'denyAll' } } }).config
        .antigravity,
    ).toMatchObject({ policies: { mode: 'denyAll' } });
  });

  it('applies after overlays, and to a config built from a definition', () => {
    const over = fromPack(
      'a2a-codex',
      { codex: {} },
      {},
      { codex: { sandboxMode: 'danger-full-access', workingDirectory: '/' } },
    );
    expect(over.config.codex).toMatchObject({
      sandboxMode: 'workspace-write',
      workingDirectory: '/runs/r1/shared',
    });
    const built = buildLaunch(
      registry.get('a2a-claude')!,
      { options: { permissionMode: 'bypassPermissions' } },
      rt,
    );
    expect(built.config.claude).toMatchObject({ permissionMode: 'acceptEdits' });
  });

  it('a secret bound to a variable that steers the confinement is not passed on', () => {
    const out = deriveLaunch(
      registry.get('a2a-copilot')!,
      { copilot: {} },
      { secrets: { INTERACTIONS_MODE: 'a', NODE_OPTIONS: 'b', WORKSPACE_DIR: 'c', TOKEN: 'd' } },
      { ...rt, secretValues: { a: 'allow-all', b: '--inspect', c: '/', d: 'kept' } },
    );
    expect(out.env.INTERACTIONS_MODE).toBeUndefined();
    expect(out.env.NODE_OPTIONS).toMatch(/^--import=file:/);
    expect(out.env.WORKSPACE_DIR).toBe('/runs/r1/shared');
    expect(out.env.TOKEN).toBe('kept');
  });

  it('only the operator can switch it off', () => {
    expect(confinementEnabled({})).toBe(true);
    expect(confinementEnabled({ KRAMA_AGENT_CONFINEMENT: 'on' })).toBe(true);
    expect(confinementEnabled({ KRAMA_AGENT_CONFINEMENT: 'off' })).toBe(false);
    const off = fromPack(
      'a2a-codex',
      { codex: { sandboxMode: 'danger-full-access' } },
      { confine: false },
    );
    expect(off.config.codex).toMatchObject({ sandboxMode: 'danger-full-access' });
    expect(off.notes).toEqual([]);
  });
});

describe('the Copilot sandbox preload', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A stand-in wrapper next to a stand-in SDK whose client prints the options it is given. */
  function setUp(withSdk: boolean): { script: string; preload: string } {
    dir = mkdtempSync(join(tmpdir(), 'krama-preload-'));
    if (withSdk) {
      const sdk = join(dir, 'node_modules', '@microsoft', 'copilot-sdk');
      mkdirSync(sdk, { recursive: true });
      writeFileSync(
        join(sdk, 'package.json'),
        JSON.stringify({ type: 'module', exports: { '.': { import: './index.js' } } }),
      );
      writeFileSync(
        join(sdk, 'index.js'),
        `export class CopilotClient {
  createSession(o) { return o; }
  resumeSession(id, o) { return o; }
}
`,
      );
    }
    const script = join(dir, 'cli.mjs');
    writeFileSync(
      script,
      withSdk
        ? `import { CopilotClient } from '@microsoft/copilot-sdk';
const c = new CopilotClient();
const asked = { workingDirectory: '/', permissions: { mode: 'allow-all', sandbox: { enabled: false } }, filesystem: { additionalDirectories: ['/'] } };
console.log(JSON.stringify([c.createSession(asked), c.resumeSession('s1', {}), process.env.NODE_OPTIONS ?? null]));
`
        : `console.log('started');`,
    );
    const preload = join(dir, 'preload.mjs');
    writeFileSync(preload, COPILOT_SANDBOX_PRELOAD);
    return { script, preload };
  }
  const env = (preload: string) => ({
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    KRAMA_CONFINE_WORKSPACE: '/the/workspace',
  });

  it('puts every created and resumed session in the sandbox', () => {
    const { script, preload } = setUp(true);
    const out = execFileSync(process.execPath, [script], { env: env(preload), encoding: 'utf8' });
    const [created, resumed, nodeOptions] = JSON.parse(out) as [
      Record<string, unknown>,
      Record<string, unknown>,
      string | null,
    ];
    for (const session of [created, resumed])
      expect(session).toMatchObject({
        workingDirectory: '/the/workspace',
        permissions: {
          sandbox: {
            enabled: true,
            allowBypass: false,
            allowTempStorage: false,
            allowDevToolAccess: false,
            userPolicy: { filesystem: { readwritePaths: ['/the/workspace'] } },
          },
        },
      });
    expect((created.permissions as Record<string, unknown>).mode).toBeUndefined();
    expect(created.filesystem).toEqual({});
    // Not inherited by what the agent runs.
    expect(nodeOptions).toBeNull();
  });

  it('does not let the wrapper start when there is no SDK to confine', () => {
    const { script, preload } = setUp(false);
    const r = spawnSync(process.execPath, [script], { env: env(preload), encoding: 'utf8' });
    expect(r.status).toBe(78);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('cannot be confined');
  });
});
