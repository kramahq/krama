import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateDeviceKey, type RunnerIdentity } from '@kramahq/runner-identity';
import { describe, expect, it } from 'vitest';
import type { CommandRunner } from '../src/exec.js';
import { createKeyStore, DpapiVault, PROTECT_SCRIPT } from '../src/keystore/index.js';
import { defaultDirs } from '../src/paths.js';
import { fakeOs } from './helpers.js';

const identity = async (): Promise<RunnerIdentity> => ({
  version: 1,
  issuer: 'https://krama.example',
  clientId: 'rnr_x',
  orgId: 'org_1',
  name: 'box',
  kind: 'client',
  resource: 'https://krama.example/api/v1/runners/connect',
  key: await generateDeviceKey(),
  attachedAt: new Date().toISOString(),
});
const dirsFor = (platform: NodeJS.Platform) =>
  defaultDirs({
    platform,
    env: { KRAMA_HOME: mkdtempSync(join(tmpdir(), 'krama-ks-')) },
    home: '/h',
  });

describe('key stores through the OS tools', () => {
  it.each([['linux'], ['darwin']] as const)(
    '%s: stores, reads and deletes, with the secret on standard input only',
    async (platform) => {
      const os = fakeOs(platform);
      const store = createKeyStore({ platform, run: os.run, dirs: dirsFor(platform) });
      const id = await identity();
      await store.save(id);
      expect(await store.load()).toEqual(id);
      for (const c of os.calls)
        expect(c.args.join(' ')).not.toContain(id.key.privateJwk['d'] as string);
      expect(
        os.calls.some(
          (c) => c.input?.includes('add-generic-password') || c.command === 'secret-tool',
        ),
      ).toBe(true);
      await store.delete();
      expect(await store.load()).toBeUndefined();
    },
  );

  it('macOS: the Keychain commands are the security tool, via -i', async () => {
    const os = fakeOs('darwin');
    const store = createKeyStore({ platform: 'darwin', run: os.run, dirs: dirsFor('darwin') });
    await store.save(await identity());
    expect(os.calls[0]).toMatchObject({ command: 'security', args: ['-i'] });
    expect(os.calls[0]!.input).toMatch(
      /^add-generic-password -U -s krama-runner -a identity .* -w \S+\n$/,
    );
    expect(os.calls[1]!.args).toEqual([
      'find-generic-password',
      '-s',
      'krama-runner',
      '-a',
      'identity',
      '-w',
    ]);
  });

  it('Linux: secret-tool store gets the secret on stdin, with attributes only on the command line', async () => {
    const os = fakeOs('linux');
    await createKeyStore({ platform: 'linux', run: os.run, dirs: dirsFor('linux') }).save(
      await identity(),
    );
    expect(os.calls[0]!.args).toEqual([
      'store',
      '--label=Krama runner',
      'service',
      'krama-runner',
      'account',
      'identity',
    ]);
    expect(os.calls[0]!.input).toBeTruthy();
  });

  it('falls back to a file only the user can read when the OS store is missing, and says so', async () => {
    const missing: CommandRunner = async () => ({ code: 127, stdout: '', stderr: 'not found' });
    const why: string[] = [];
    const store = createKeyStore({
      platform: 'linux',
      run: missing,
      dirs: dirsFor('linux'),
      onFallback: (w) => why.push(w),
    });
    const id = await identity();
    await store.save(id);
    expect(why).toHaveLength(1);
    expect(store.where).toBe('a file only you can read');
    expect(await store.load()).toEqual(id);
  });

  it('reports a store that is there but refuses, instead of "not attached"', async () => {
    const refuses: CommandRunner = async () => ({ code: 51, stdout: '', stderr: 'locked' });
    const store = createKeyStore({ platform: 'darwin', run: refuses, dirs: dirsFor('darwin') });
    await expect(store.load()).rejects.toThrow(/locked/);
  });

  it('Windows: PowerShell protects and unprotects with DPAPI; the secret is on stdin', async () => {
    const calls: { args: readonly string[]; input?: string | undefined }[] = [];
    const run: CommandRunner = async (_c, args, o) => {
      calls.push({ args, input: o?.input });
      return args.at(-1) === PROTECT_SCRIPT
        ? { code: 0, stdout: `01000000d08c9ddf-${o?.input}\r\n`, stderr: '' }
        : { code: 0, stdout: (o?.input ?? '').replace('01000000d08c9ddf-', ''), stderr: '' };
    };
    const vault = new DpapiVault(run, join(dirsFor('win32').config, 'identity.dpapi'));
    await vault.put('c2VjcmV0');
    expect(await vault.get()).toBe('c2VjcmV0');
    expect(calls[0]!.input).toBe('c2VjcmV0');
    expect(calls[0]!.args.join(' ')).not.toContain('c2VjcmV0');
    expect(calls[0]!.args.join(' ')).toContain('ConvertFrom-SecureString');
    await vault.remove();
    expect(await vault.get()).toBeUndefined();
  });
});

// A real Windows DPAPI round trip: the machine's own PowerShell and user key.
describe.skipIf(process.platform !== 'win32' || process.env['KRAMA_SLOW_TESTS'] !== '1')(
  'Windows DPAPI (real)',
  () => {
    it('protects and unprotects an identity for this user', async () => {
      const { runCommand } = await import('../src/exec.js');
      const dirs = dirsFor('win32');
      const store = createKeyStore({ platform: 'win32', run: runCommand, dirs });
      const id = await identity();
      await store.save(id);
      expect(store.where).toBe('Windows DPAPI');
      const { readFile } = await import('node:fs/promises');
      const onDisk = await readFile(join(dirs.config, 'identity.dpapi'), 'utf8');
      expect(onDisk).not.toContain(id.key.thumbprint);
      expect(onDisk).not.toContain(id.clientId);
      expect(await store.load()).toEqual(id);
      await store.delete();
      expect(await store.load()).toBeUndefined();
    });
  },
);
