import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Builds the single executable with this machine's own Node (no download) and runs it. Slow: opt in with KRAMA_SLOW_TESTS=1.
describe.skipIf(process.env['KRAMA_SLOW_TESTS'] !== '1')('the single executable', () => {
  it('is one file that runs without Node installed alongside, and is listed in SHA256SUMS', async () => {
    const out = mkdtempSync(join(tmpdir(), 'krama-pkg-'));
    const { main, hostTarget } = (await import('../scripts/package.mjs')) as {
      main(argv: string[]): Promise<string>;
      hostTarget(): string;
    };
    const exe = await main(['--out', out, '--node-binary', process.execPath]);
    const help = execFileSync(exe, ['runner', '--help'], { encoding: 'utf8' });
    expect(help).toContain('krama runner');
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
    expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  krama-${hostTarget()}`));
  }, 120_000);
});
