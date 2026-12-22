import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { findBuiltUi } from '../src/ui-dir.js';

const root = mkdtempSync(join(tmpdir(), 'krama-uidir-'));
// An install, apart from the checkout above, so the checkout's apps/ui/dist is not found from it.
const installed = mkdtempSync(join(tmpdir(), 'krama-uidir-installed-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(installed, { recursive: true, force: true });
});

describe('findBuiltUi in a checkout', () => {
  const file = join(root, 'apps', 'cli', 'dist', 'commands', 'serve.js');
  mkdirSync(join(root, 'apps', 'cli', 'dist', 'commands'), { recursive: true });

  it('finds nothing until the app is built', () => {
    mkdirSync(join(root, 'apps', 'ui', 'dist'), { recursive: true });
    expect(findBuiltUi(file)).toBeUndefined();
  });

  it('finds apps/ui/dist above the compiled file once it has an index.html', () => {
    writeFileSync(join(root, 'apps', 'ui', 'dist', 'index.html'), '<html></html>');
    expect(findBuiltUi(file)).toBe(join(root, 'apps', 'ui', 'dist'));
  });

  it('gives up after the given number of levels', () => {
    expect(findBuiltUi(file, 1)).toBeUndefined();
  });
});

describe('findBuiltUi in an installed package', () => {
  const pkg = join(installed, 'node_modules', 'kramahq');
  const file = join(pkg, 'dist', 'commands', 'serve.js');
  mkdirSync(join(pkg, 'dist', 'commands'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"kramahq"}');

  it('finds nothing when the package carries no built app', () => {
    expect(findBuiltUi(file)).toBeUndefined();
  });

  it('finds the ui folder beside the package.json', () => {
    mkdirSync(join(pkg, 'ui'), { recursive: true });
    writeFileSync(join(pkg, 'ui', 'index.html'), '<html></html>');
    expect(findBuiltUi(file)).toBe(join(pkg, 'ui'));
  });

  it("prefers the package's own copy to a checkout's apps/ui/dist", () => {
    const cli = join(root, 'apps', 'cli');
    writeFileSync(join(cli, 'package.json'), '{"name":"kramahq"}');
    mkdirSync(join(cli, 'ui'), { recursive: true });
    writeFileSync(join(cli, 'ui', 'index.html'), '<html></html>');
    try {
      expect(findBuiltUi(join(cli, 'dist', 'commands', 'serve.js'))).toBe(join(cli, 'ui'));
    } finally {
      rmSync(join(cli, 'ui'), { recursive: true, force: true });
      rmSync(join(cli, 'package.json'));
    }
  });
});

describe('scripts/copy-ui.mjs (the prepack step)', () => {
  const script = fileURLToPath(new URL('../scripts/copy-ui.mjs', import.meta.url));
  const copy = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const to = join(root, 'packed', 'ui');

  it('fails, and leaves no folder, when the web app is not built', () => {
    const r = copy('--from', join(root, 'nothing-here'), '--to', to);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('The web app is not built');
    expect(existsSync(to)).toBe(false);
  });

  it('copies the built app, and --clean removes it again', () => {
    const from = join(root, 'apps', 'ui', 'dist');
    mkdirSync(join(from, 'assets'), { recursive: true });
    writeFileSync(join(from, 'assets', 'app.js'), 'x');
    expect(copy('--from', from, '--to', to).status).toBe(0);
    expect(readFileSync(join(to, 'index.html'), 'utf8')).toBe('<html></html>');
    expect(existsSync(join(to, 'assets', 'app.js'))).toBe(true);
    expect(copy('--to', to, '--clean').status).toBe(0);
    expect(existsSync(to)).toBe(false);
  });
});
