import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LocalTrust,
  PolicyFileError,
  PolicyGate,
  PolicyStore,
  defaultPolicy,
  mcpServersRefused,
  parsePolicy,
  sourceTrusted,
  toLocalPolicy,
  POLICY_TEMPLATE,
} from '../src/index.js';

const D1 = `sha256:${'1'.repeat(64)}`;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'krama policy '));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the local policy file', () => {
  it('has safe defaults: attended runs only, no trusted sources, a 1 MiB upload limit', () => {
    const p = defaultPolicy();
    expect(p.acceptUnattended).toBe(false);
    expect(p.trustedSources).toEqual([]);
    expect(p.uploads.maxFileBytes).toBe(1024 * 1024);
    expect(p.keepAwake).toBe('while-running');
    expect(p.backends).toBeUndefined();
    expect(parsePolicy('')).toEqual(p);
  });

  it('reads every setting', () => {
    const p = parsePolicy(`
backends: [a2a-codex]
workspaceRoots: [/work]
mcpServers: [github, { name: fs, command: npx }]
overlayAllow: [model]
acceptUnattended: true
trustedSources:
  - { type: git, url: "https://github.com/acme/agents.git", ref: main }
  - { type: pack, name: acme/reviewer }
uploads: { maxFileBytes: 500 }
keepAwake: never
`);
    expect(toLocalPolicy(p)).toEqual({
      allowedBackends: ['a2a-codex'],
      workspaceRoots: ['/work'],
    });
    expect(p.acceptUnattended).toBe(true);
    expect(p.uploads.maxFileBytes).toBe(500);
    expect(p.keepAwake).toBe('never');
  });

  it('refuses a file it does not understand, with a message that says where', () => {
    expect(() => parsePolicy('acceptUnattended: yes please')).toThrow(PolicyFileError);
    expect(() => parsePolicy('acceptUnattended: yes please')).toThrow(/acceptUnattended/);
    // A misspelt key is an error, never silently ignored.
    expect(() => parsePolicy('acceptUnatended: true')).toThrow(/Unrecognized key/);
    expect(() => parsePolicy('backends: [a\n')).toThrow(/not valid YAML/);
    expect(() => parsePolicy('trustedSources: [{ type: git }]')).toThrow(PolicyFileError);
  });

  it('is not started from a malformed file, and a missing file means the defaults', () => {
    expect(() => LocalTrust.open(dir).readPolicy()).not.toThrow();
    writeFileSync(join(dir, 'runner.yaml'), 'keepAwake: sometimes');
    expect(() => LocalTrust.open(dir)).toThrow(/keepAwake/);
  });

  it('writes a documented template that parses to the defaults', () => {
    expect(parsePolicy(POLICY_TEMPLATE)).toEqual(defaultPolicy());
    const t = LocalTrust.open(dir);
    expect(t.initPolicy()).toBe(true);
    expect(t.initPolicy()).toBe(false);
    expect(readFileSync(join(dir, 'runner.yaml'), 'utf8')).toContain('acceptUnattended: false');
  });

  it('is read again when the file changes, and a broken file closes everything instead of keeping the old one', () => {
    const t = LocalTrust.open(dir);
    t.writePolicy({ acceptUnattended: true });
    expect(t.readPolicy().policy.acceptUnattended).toBe(true);
    const seen: (string | undefined)[] = [];
    t.policy.onChange((s) => seen.push(s.error));
    writeFileSync(join(dir, 'runner.yaml'), 'acceptUnattended: [oops');
    const s = t.policy.state();
    expect(s.error).toMatch(/not valid YAML/);
    expect(seen).toHaveLength(1);
    writeFileSync(join(dir, 'runner.yaml'), 'acceptUnattended: false\n# fixed');
    expect(t.policy.state()).toEqual({
      policy: expect.objectContaining({ acceptUnattended: false }),
    });
  });

  it('feeds the backend and folder checks of the gate, and sees a change without a restart', () => {
    const t = LocalTrust.open(dir);
    t.writePolicy({ backends: ['a2a-codex'] });
    const gate = new PolicyGate(() => toLocalPolicy(t.policy.policy));
    expect(() => gate.checkBackend('a2a-claude')).toThrow(/does not allow the backend/);
    t.writePolicy({ backends: ['a2a-claude'] });
    expect(() => gate.checkBackend('a2a-claude')).not.toThrow();
  });

  it('matches trusted sources on what the control plane says, normalised, and honours pinned digests', () => {
    const p = parsePolicy(`
trustedSources:
  - { type: git, url: "https://github.com/acme/agents", ref: main }
  - { type: pack, name: acme/reviewer, digests: ["${D1}"] }
`);
    const git = (url: string, ref?: string) => ({
      type: 'git' as const,
      url,
      ...(ref ? { ref } : {}),
    });
    expect(sourceTrusted(p, git('git@github.com:acme/agents.git', 'main'), D1)).toBe(true);
    expect(sourceTrusted(p, git('https://GITHUB.com/acme/agents/', 'main'), D1)).toBe(true);
    expect(sourceTrusted(p, git('https://github.com/acme/agents', 'dev'), D1)).toBe(false);
    expect(sourceTrusted(p, git('https://github.com/evil/agents', 'main'), D1)).toBe(false);
    expect(sourceTrusted(p, { type: 'pack', name: 'acme/reviewer' }, D1)).toBe(true);
    expect(
      sourceTrusted(p, { type: 'pack', name: 'acme/reviewer' }, `sha256:${'2'.repeat(64)}`),
    ).toBe(false);
    expect(sourceTrusted(p, { type: 'local', name: 'acme/reviewer' }, D1)).toBe(false);
    expect(sourceTrusted(p, undefined, D1)).toBe(false);
    expect(sourceTrusted(defaultPolicy(), git('https://github.com/acme/agents'), D1)).toBe(false);
  });

  it('lets only the listed MCP servers through, by name or by name and command', () => {
    const p = parsePolicy('mcpServers: [github, { name: fs, command: npx -y fs }]');
    expect(
      mcpServersRefused(p, [{ name: 'github' }, { name: 'fs', command: 'npx -y fs' }]),
    ).toEqual([]);
    expect(mcpServersRefused(p, [{ name: 'fs', command: 'sh -c x' }, { name: 'other' }])).toEqual([
      'fs',
      'other',
    ]);
    expect(mcpServersRefused(defaultPolicy(), [{ name: 'anything' }])).toEqual([]);
    expect(mcpServersRefused(parsePolicy('mcpServers: []'), [{ name: 'a' }])).toEqual(['a']);
  });

  it('holds an in-memory policy that never changes', () => {
    const s = PolicyStore.of({ acceptUnattended: true });
    expect(s.state().policy.acceptUnattended).toBe(true);
    expect(s.refresh(true)).toBe(false);
  });
});
