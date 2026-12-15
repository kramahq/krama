import { describe, expect, it } from 'vitest';
import { safeFileName, uniqueFileNames } from '../../src/index.js';

describe('safeFileName', () => {
  it.each([
    ['report.pdf', 'report.pdf'],
    ['..\\..\\evil', 'evil'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\a.txt', 'a.txt'],
    ['C:evil.txt', 'C_evil.txt'],
    ['.env', 'env'],
    ['...hidden.txt', 'hidden.txt'],
    ['  spaced name .txt ', 'spaced name.txt'],
    ['trailing dots...', 'trailing dots'],
    ['CON.txt', '_CON.txt'],
    ['con', '_con'],
    ['Lpt1.tar.gz', '_Lpt1.tar.gz'],
    ['console.txt', 'console.txt'],
    ['a<b>:"c"|d?e*.txt', 'a_b___c__d_e_.txt'],
    ['bad\u0000\u0007name\u202egpj.exe', 'badnamegpj.exe'],
    ['Über café 日本語.md', 'Über café 日本語.md'],
    ['', 'file'],
    ['....', 'file'],
    ['/', 'file'],
  ])('%j -> %j', (raw, want) => {
    expect(safeFileName(raw)).toBe(want);
  });

  it('caps the length and keeps the extension', () => {
    const out = safeFileName(`${'x'.repeat(500)}.docx`);
    expect([...out].length).toBeLessThanOrEqual(120);
    expect(out.endsWith('.docx')).toBe(true);
  });

  it('normalises unicode to one form', () => {
    expect(safeFileName('cafe\u0301.txt')).toBe('caf\u00e9.txt');
  });
});

describe('uniqueFileNames', () => {
  it('numbers repeats in order, case-insensitively, and avoids taken names', () => {
    expect(uniqueFileNames(['a.txt', 'A.txt', 'a.txt', 'b', 'b'], ['manifest.json'])).toEqual([
      'a.txt',
      'A (2).txt',
      'a (3).txt',
      'b',
      'b (2)',
    ]);
    expect(uniqueFileNames(['manifest.json'], ['manifest.json'])).toEqual(['manifest (2).json']);
  });
  it('skips a number a name already holds', () => {
    expect(uniqueFileNames(['a.txt', 'a (2).txt', 'a.txt'])).toEqual([
      'a.txt',
      'a (2).txt',
      'a (3).txt',
    ]);
  });
});
