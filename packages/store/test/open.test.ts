import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { openPglite } from '../src/index.js';

const base = mkdtempSync(join(tmpdir(), 'krama-open-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

it('makes the folders it keeps its data in, when the home does not exist yet', async () => {
  const dir = join(base, 'new-home', 'db');
  const store = await openPglite(dir);
  await store.close();
  expect(existsSync(dir)).toBe(true);
});
