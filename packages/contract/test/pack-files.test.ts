import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(new URL('../../../scripts/check-pack-files.mjs', import.meta.url));
const check = (cwd: string) => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });

// A copy of the package as it is before a pack: its package.json, README and LICENSE, and what the build makes.
const copy = mkdtempSync(join(tmpdir(), 'krama-contract-pack-'));
afterAll(() => rmSync(copy, { recursive: true, force: true }));
for (const f of ['package.json', 'README.md', 'LICENSE', 'dist', 'fixtures', 'schemas'])
  cpSync(join(pkgDir, f), join(copy, f), { recursive: true });

describe('the prepack check (scripts/check-pack-files.mjs)', () => {
  it('the build makes openapi.json, which the package exports', () => {
    expect(existsSync(join(pkgDir, 'openapi.json'))).toBe(true);
  });

  it('refuses to pack without openapi.json', () => {
    const r = check(copy);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('openapi.json');
  });

  it('passes once every path package.json points at is there', () => {
    cpSync(join(pkgDir, 'openapi.json'), join(copy, 'openapi.json'));
    const r = check(copy);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
