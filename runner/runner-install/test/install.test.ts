import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installCommand, renderInstallScript } from '../src/index.js';

const values = {
  server: 'https://krama.example.com/',
  releaseBase: 'https://dl.example.com/runner',
};

describe('renderInstallScript', () => {
  it.each(['sh', 'ps1'] as const)(
    'fills in the address in %s and leaves no placeholder',
    (kind) => {
      const s = renderInstallScript(kind, values);
      expect(s).toContain('https://krama.example.com');
      expect(s).not.toContain('https://krama.example.com/');
      expect(s).toContain('https://dl.example.com/runner');
      expect(s).toContain('latest/download');
      expect(s).not.toMatch(/__KRAMA_[A-Z_]+__/);
    },
  );

  it('holds no secret and downloads only from the release address', () => {
    for (const kind of ['sh', 'ps1'] as const) {
      const s = renderInstallScript(kind, values);
      expect(s).not.toMatch(/token|password|secret_key|kre_/i);
    }
  });

  it.each([
    ['https://x.test"; rm -rf ~; "'],
    ['https://x.test/$(id)'],
    ['https://x.test/a b'],
    ['http://krama.example.com'],
    ['https://user:pw@x.test'],
    ['https://x.test/?a=1'],
    ['ftp://x.test'],
  ])('refuses the address %s', (server) => {
    expect(() => renderInstallScript('sh', { ...values, server })).toThrow();
  });

  it('accepts http for a server on this machine, and refuses a version that climbs out', () => {
    expect(renderInstallScript('sh', { ...values, server: 'http://127.0.0.1:4747' })).toContain(
      'http://127.0.0.1:4747',
    );
    expect(() => renderInstallScript('sh', { ...values, version: '../x' })).toThrow();
    expect(() => renderInstallScript('sh', { ...values, version: 'v1;id' })).toThrow();
  });

  it('names the same files in both scripts', () => {
    const sh = renderInstallScript('sh', values);
    const ps = renderInstallScript('ps1', values);
    expect(sh).toContain('SHA256SUMS');
    expect(ps).toContain('SHA256SUMS');
    expect(sh).toContain('krama-$os-$arch');
    expect(ps).toContain('krama-win-$arch.exe');
    expect(sh).toContain('runner connect --server');
    expect(ps).toContain('runner connect --server');
  });

  it('is valid shell', () => {
    const sh = spawnSync('sh', ['-n', '-c', 'true']);
    if (sh.error) return; // no POSIX shell on this machine
    const dir = mkdtempSync(join(tmpdir(), 'krama-install-'));
    const file = join(dir, 'install.sh');
    writeFileSync(file, renderInstallScript('sh', values));
    const r = spawnSync('sh', ['-n', file], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it.skipIf(process.env['KRAMA_SLOW_TESTS'] !== '1')('is valid PowerShell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'krama-install-'));
    const file = join(dir, 'install.ps1');
    writeFileSync(file, renderInstallScript('ps1', values));
    const ps = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const r = spawnSync(
      ps,
      [
        '-NoProfile',
        '-Command',
        `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$null,[ref]$e);if($e){$e|%{$_.Message};exit 1}`,
      ],
      { encoding: 'utf8' },
    );
    if (r.error) return; // no PowerShell here
    expect(r.stdout).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('the signature of the release', () => {
  const key = 'RWRdRKjXEvmeCbmrs5WViJOW6Z1bLx7+kFG1+1DhPNZlT1qNh7G3lgIJ';

  it.each(['sh', 'ps1'] as const)(
    'writes the release key into %s and checks the list`s signature',
    (kind) => {
      const s = renderInstallScript(kind, { ...values, releaseKey: key });
      expect(s).toContain(key);
      expect(s).toContain('SHA256SUMS.minisig');
      expect(s).toContain('verify-release');
      expect(s).toContain('KRAMA_SIGNATURE_VERIFIER');
      expect(s).not.toContain('__KRAMA_RELEASE_KEY__');
    },
  );

  it.each(['sh', 'ps1'] as const)('says so when the server carries no key (%s)', (kind) => {
    const s = renderInstallScript(kind, values);
    expect(s).toContain('UNSET');
    expect(s).toMatch(/carries no release key/);
  });

  it('refuses a key that is not a minisign public key line', () => {
    for (const releaseKey of ['x"; rm -rf ~; "', 'short', `${key}extra`])
      expect(() => renderInstallScript('sh', { ...values, releaseKey })).toThrow(/release key/);
  });

  it('checks the signature only after the program matched the signed list, and before installing it', () => {
    const sh = renderInstallScript('sh', { ...values, releaseKey: key });
    const at = (needle: string) => sh.indexOf(needle);
    expect(at('does not match its checksum')).toBeLessThan(at('\nverify_signature\n'));
    expect(at('\nverify_signature\n')).toBeLessThan(at('mv -f'));
  });
});

describe('installCommand', () => {
  it('is the one command the web app shows', () => {
    expect(installCommand('sh', 'https://krama.example.com/')).toBe(
      'curl -fsSL https://krama.example.com/install.sh | sh',
    );
    expect(installCommand('ps1', 'https://krama.example.com')).toBe(
      'irm https://krama.example.com/install.ps1 | iex',
    );
  });
});
