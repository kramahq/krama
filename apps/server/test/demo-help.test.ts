import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/demo/run.js';

describe('krama-demo --help', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['--help', '-h'])('%s prints the usage and runs nothing', async (flag) => {
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void printed.push(line));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const homes = () => readdirSync(tmpdir()).filter((f) => f.startsWith('krama-demo-')).length;
    const before = homes();

    await main(['--yes', flag]);

    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain('Usage: krama-demo');
    // A demo that had started would have made its data directory, printed a timeline and ended the process.
    expect(homes()).toBe(before);
    expect(exit).not.toHaveBeenCalled();
  });
});
