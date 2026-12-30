import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentTools,
  BackendRegistry,
  type BackendDescriptor,
  type CommandRunner,
  type ModelCredentials,
} from '../src/index.js';
import { parseModels } from '../src/tools/models.js';

const builtins = BackendRegistry.withBuiltins();
const codex = builtins.get('a2a-codex')!;
const AT = Date.parse('2026-12-30T08:00:00Z');

const list = (...ids: string[]) =>
  JSON.stringify({ schema: 1, ok: true, models: ids.map((id) => ({ id })), default: ids[0] });
const none = (code: string, message = 'Because.') =>
  JSON.stringify({ schema: 1, ok: false, code, message });

/** A machine with the Codex wrapper installed, whose `models` answers what the test says. */
function machine(o: { signedIn?: boolean; version?: string } = {}) {
  const version = o.version ?? codex.package.version!;
  const d: BackendDescriptor = { ...codex, package: { ...codex.package, version } };
  const root = mkdtempSync(join(tmpdir(), 'krama-models-'));
  const dir = join(root, `a2a-codex@${version}`);
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.bin', 'a2a-codex'), '#!/bin/sh');
  writeFileSync(join(dir, '.krama-wrapper.json'), '{}');
  mkdirSync(join(dir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
  const m = {
    now: AT,
    signedIn: o.signedIn ?? true,
    says: list('gpt-9'),
    /** Holds the answer back until it is resolved. */
    slow: undefined as Promise<void> | undefined,
    asked: [] as { env: NodeJS.ProcessEnv; cwd: string | undefined }[],
  };
  const run: CommandRunner = async (_command, args, options) => {
    if (args.at(-2) === 'models') {
      m.asked.push({ env: options!.env!, cwd: options!.cwd });
      await m.slow;
      return { code: 0, stdout: `${m.says}\n`, stderr: 'a log line' };
    }
    if (args.at(-1) === 'status')
      return { code: 0, stdout: m.signedIn ? 'Logged in' : 'Not logged in', stderr: '' };
    return { code: 0, stdout: 'v1.2.3', stderr: '' };
  };
  const tools = new AgentTools({
    root,
    platform: 'linux',
    env: { PATH: '', HOME: '/home/ana', KRAMA_TOKEN: 'not-for-agents' },
    run,
    now: () => new Date(m.now),
    modelsPatienceMs: 20,
  });
  const models = async (
    ask: { credentials?: ModelCredentials; freshModels?: boolean; scope?: string } = {},
  ) => {
    const { credentials, ...rest } = ask;
    return (await tools.report([d], { ...rest, credentials: () => credentials }))[0]!.models;
  };
  return { m, models };
}

describe('the models a provider lists on a machine', () => {
  it('are asked of the wrapper that is installed, with nothing of Krama and not in its folder', async () => {
    const { m, models } = machine();
    m.says = list('gpt-9', 'gpt-8');
    expect(await models()).toEqual({
      items: [{ id: 'gpt-9' }, { id: 'gpt-8' }],
      default: 'gpt-9',
      at: '2026-12-30T08:00:00.000Z',
    });
    expect(m.asked[0]!.env).toMatchObject({ HOME: '/home/ana' });
    expect(JSON.stringify(m.asked[0]!.env)).not.toContain('not-for-agents');
    expect(m.asked[0]!.cwd).toBe(tmpdir());
  });

  it('are remembered for an hour, and asked again when a person wants it', async () => {
    const { m, models } = machine();
    await models();
    m.says = list('gpt-10');
    m.now += 30 * 60_000;
    expect((await models())!.items).toEqual([{ id: 'gpt-9' }]);
    expect((await models({ freshModels: true }))!.items).toEqual([{ id: 'gpt-10' }]);
    expect(m.asked).toHaveLength(2);
    m.now += 61 * 60_000;
    await models();
    expect(m.asked).toHaveLength(3);
  });

  it('never start an older wrapper, which would take the word for nothing and start its server', async () => {
    const { m, models } = machine({ version: '2.4.0' });
    expect(await models({ freshModels: true })).toBeUndefined();
    expect(m.asked).toHaveLength(0);
  });

  it('are not asked for while nobody is signed in, and are right after a sign-in', async () => {
    const { m, models } = machine({ signedIn: false });
    expect(await models()).toMatchObject({ items: [], problem: { code: 'signed-out' } });
    expect(m.asked).toHaveLength(0);
    m.signedIn = true;
    expect((await models())!.items).toEqual([{ id: 'gpt-9' }]);
  });

  it('are asked for with the key saved in Krama, and again when that key changes', async () => {
    const { m, models } = machine({ signedIn: false });
    await models({ credentials: { OPENAI_API_KEY: 'sk-one' } });
    await models({ credentials: { OPENAI_API_KEY: 'sk-one' } });
    await models({ credentials: { OPENAI_API_KEY: 'sk-two' } });
    expect(m.asked.map((a) => a.env['OPENAI_API_KEY'])).toEqual(['sk-one', 'sk-two']);
  });

  it('are not those of the machine’s own login where several people share the server', async () => {
    const { m, models } = machine({ signedIn: true });
    expect(await models({ credentials: 'none' })).toMatchObject({
      items: [],
      problem: { code: 'signed-out', message: expect.stringContaining('Credentials') },
    });
    expect(m.asked).toHaveLength(0);
  });

  it('of one organisation are not shown to another on the same machine', async () => {
    const { m, models } = machine();
    m.says = list('for-a');
    await models({ scope: 'org_a' });
    m.says = list('for-b');
    expect((await models({ scope: 'org_b' }))!.items).toEqual([{ id: 'for-b' }]);
    expect((await models({ scope: 'org_a' }))!.items).toEqual([{ id: 'for-a' }]);
  });

  it('stay when the provider cannot be asked again, with why, and are soon asked for again', async () => {
    const { m, models } = machine();
    await models();
    m.says = none('failed', 'No network.');
    m.now += 5 * 60_000;
    expect(await models({ freshModels: true })).toEqual({
      items: [{ id: 'gpt-9' }],
      default: 'gpt-9',
      problem: { code: 'failed', message: 'No network.' },
      at: '2026-12-30T08:00:00.000Z',
    });
    m.says = list('gpt-10');
    m.now += 61_000;
    expect(await models()).toMatchObject({ items: [{ id: 'gpt-10' }] });
    expect((await models())!.problem).toBeUndefined();
  });

  it('go when the provider says the account has none', async () => {
    const { m, models } = machine();
    await models();
    m.says = none('empty', 'Not this account.');
    expect(await models({ freshModels: true })).toMatchObject({
      items: [],
      problem: { code: 'empty' },
    });
  });

  it('do not hold up a look at the machine when the provider is slow, and are there the next time', async () => {
    const { m, models } = machine();
    let answer = () => {};
    m.slow = new Promise((resolve) => (answer = resolve));
    expect(await models()).toBeUndefined();
    const wanted = models({ freshModels: true });
    // The look at the sign-in comes first.
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer();
    // Who asks for the models waits for them, and shares the question that was already on its way.
    expect((await wanted)!.items).toEqual([{ id: 'gpt-9' }]);
    expect((await models())!.items).toEqual([{ id: 'gpt-9' }]);
    expect(m.asked).toHaveLength(1);
  });

  it('are asked for once when several people look at the same time', async () => {
    const { m, models } = machine();
    await Promise.all([models(), models(), models({ freshModels: true })]);
    expect(m.asked).toHaveLength(1);
  });

  it('never pass on a key the provider repeats in its answer', async () => {
    const { m, models } = machine();
    m.says = none('failed', 'Key sk-secret-1 was refused');
    const said = await models({ credentials: { OPENAI_API_KEY: 'sk-secret-1' } });
    expect(said!.problem!.message).toBe('Key [key] was refused');
  });
});

describe('reading the answer', () => {
  it('takes the last line, and nothing that is not the answer', () => {
    expect(parseModels(`warming up\n${list('a')}\n`)).toEqual({
      items: [{ id: 'a' }],
      default: 'a',
    });
    for (const bad of ['', 'Listening on 3020', '[]', '{"ok":true}', '{"schema":1,"ok":true}'])
      expect(parseModels(bad)).toBeUndefined();
  });

  it('keeps what a person chooses by, and leaves out a name that is too long to be right', () => {
    const models = [
      { id: 'sonnet', name: 'Sonnet 9', resolvesTo: 'claude-sonnet-9', description: 'Fast' },
      { id: 'same', name: 'same' },
      { id: 'x'.repeat(201) },
      { name: 'no id' },
    ];
    expect(parseModels(JSON.stringify({ schema: 1, ok: true, models }))).toEqual({
      items: [{ id: 'sonnet', name: 'Sonnet 9', resolvesTo: 'claude-sonnet-9' }, { id: 'same' }],
    });
  });
});

describe('the suggestions', () => {
  it('start with `auto` for every backend, so a new agent works with any account', () => {
    for (const d of builtins.list()) expect(d.models[0], d.id).toBe('auto');
  });

  it('come with the version of the wrapper that can list models', () => {
    // The Antigravity SDK has no list, so its wrapper is not asked.
    expect(builtins.list().flatMap((d) => (d.listsModels ? [] : [d.id]))).toEqual([
      'a2a-antigravity',
    ]);
  });
});
