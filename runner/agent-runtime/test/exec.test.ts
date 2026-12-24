/** Ending a program before it is done: closing Krama while npm downloads a tool must not wait for npm, nor leave it at work. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCommand } from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'krama exec '));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));

/** A program that starts another (as cmd.exe starts npm on Windows), writes down who that is, and waits. */
const PARENT = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
require('node:fs').writeFileSync('child.pid', String(child.pid));
setInterval(() => {}, 1000);
`;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const started = async (): Promise<number> => {
  const file = join(dir, 'child.pid');
  await vi.waitFor(() => expect(existsSync(file) && readFileSync(file, 'utf8')).toMatch(/^\d+$/), {
    timeout: 15_000,
  });
  return Number(readFileSync(file, 'utf8'));
};
const run = (options: { signal?: AbortSignal; timeoutMs?: number }) => {
  writeFileSync(join(dir, 'parent.cjs'), PARENT);
  return runCommand(process.execPath, ['parent.cjs'], { cwd: dir, ownGroup: true, ...options });
};

it('ends the program and what it started when it is told to stop', async () => {
  const stop = new AbortController();
  const result = run({ signal: stop.signal, timeoutMs: 120_000 });
  const child = await started();
  stop.abort();
  expect(await result).toMatchObject({ code: 125 });
  await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 10_000 });
}, 40_000);

it('ends both when the time is up', async () => {
  const result = run({ timeoutMs: 5_000 });
  const child = await started();
  expect(await result).toMatchObject({ code: 124 });
  await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 10_000 });
}, 40_000);

it('starts nothing once it was told to stop', async () => {
  expect(await run({ signal: AbortSignal.abort() })).toMatchObject({ code: 125 });
  expect(existsSync(join(dir, 'child.pid'))).toBe(false);
});
