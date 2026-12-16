import { readFileSync } from 'node:fs';
import { sep } from 'node:path';
import { OAuthError, RunnerRevokedError } from '@kramahq/runner-identity';
import { WebSocketConnectError } from '@kramahq/runner-ws';
import { describe, expect, it } from 'vitest';
import { parseDevArgs } from '../src/args.js';
import { connectCommand, normaliseServer } from '../src/connect.js';
import { defaultDirs } from '../src/paths.js';
import { createPrinter } from '../src/output.js';
import { askPolicy } from '../src/questions.js';
import { explainProblem } from '../src/problems.js';
import { runnerProgram } from '../src/launcher.js';
import { RUNNER_VERSION } from '../src/version.js';
import { scriptedPrompter, testHost } from './helpers.js';

describe('small things', () => {
  it('the version matches package.json', () => {
    expect(RUNNER_VERSION).toBe(
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
    );
  });

  it('folders are in the user profile of each system, or KRAMA_HOME', () => {
    expect(
      defaultDirs({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, home: 'C:\\H' }).bin,
    ).toMatch(/Krama[\\/]bin$/);
    expect(defaultDirs({ platform: 'linux', env: {}, home: '/h' }).bin).toBe(
      '/h/.krama/bin'.replace(/\//g, sep),
    );
    expect(
      defaultDirs({ platform: 'linux', env: { KRAMA_HOME: '/k' }, home: '/h' }).config,
    ).toMatch(/k[\\/]runner$/);
  });

  it('server addresses: a bare host is https, http only for this machine', () => {
    expect(normaliseServer('krama.example.com/')).toBe('https://krama.example.com');
    expect(normaliseServer('http://127.0.0.1:4747')).toBe('http://127.0.0.1:4747');
    expect(() => normaliseServer('http://krama.example.com')).toThrow();
  });

  it('the development path still needs --dev', () => {
    expect(() => parseDevArgs(['--server', 'x'], { KRAMA_TOKEN: 't' })).toThrow(/--dev/);
  });

  it('the program is the single executable, or node and the script', () => {
    expect(runnerProgram({ isSea: true, execPath: '/k/krama', script: '/k/krama' })).toEqual([
      '/k/krama',
    ]);
    expect(runnerProgram({ isSea: false, execPath: '/n/node', script: '/s/bin.js' })).toEqual([
      '/n/node',
      '/s/bin.js',
    ]);
  });

  it('plain output hides detail, verbose shows it', () => {
    const out: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: () => undefined };
    const plain = createPrinter(io, false);
    plain.say('a');
    plain.detail('b');
    createPrinter(io, true).detail('c');
    expect(out.join('')).toBe('a\n  c\n');
  });

  it('revoked and stale proofs are explained; a stale proof says to check the clock', () => {
    expect(explainProblem(new RunnerRevokedError('x'), 'https://k.example')).toContain(
      'runner connect --server https://k.example',
    );
    expect(
      explainProblem(
        new OAuthError('invalid_dpop_proof', 'iat is in the future', 400),
        'https://k',
      ),
    ).toMatch(/clock/);
    expect(explainProblem(new WebSocketConnectError('x', { status: 401 }), 'https://k')).toMatch(
      /clock/,
    );
    expect(explainProblem(new WebSocketConnectError('x', { status: 404 }), 'https://k')).toContain(
      '404',
    );
    expect(
      explainProblem(new OAuthError('invalid_client', undefined, 401), 'https://k'),
    ).toBeUndefined();
  });

  it('questions: defaults without a terminal; answers and missing folders with one', async () => {
    const q = testHost({
      interactive: true,
      prompter: scriptedPrompter([true, `~, ${'/no/such/folder'}`, false]),
    });
    const out: string[] = [];
    const p = createPrinter({ out: (t) => void out.push(t), err: () => undefined }, false);
    const a = await askPolicy(q.host, p, {});
    expect(a).toMatchObject({ acceptUnattended: true, workspaceRoots: [q.home], keepAwake: false });
    expect(out.join('')).toContain('does not exist');
    const none = testHost();
    expect(await askPolicy(none.host, p, {})).toMatchObject({
      acceptUnattended: false,
      keepAwake: true,
    });
  });

  it('connect rejects unknown flags with the usage', async () => {
    const t = testHost();
    expect(await connectCommand(['--nope'], t.host)).toBe(2);
    expect(t.errText()).toContain('krama runner connect');
  });
});
