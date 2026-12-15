import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findBuiltUi } from '../src/ui-dir.js';

const root = mkdtempSync(join(tmpdir(), 'krama-uidir-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('findBuiltUi', () => {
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
