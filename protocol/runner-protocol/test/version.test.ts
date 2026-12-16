import { describe, expect, it } from 'vitest';
import { compareVersions, isNewerVersion, parseVersion } from '../src/index.js';

describe('release versions', () => {
  it('parses releases and pre-releases, and nothing else', () => {
    expect(parseVersion('1.4.0')).toEqual({ major: 1, minor: 4, patch: 0, pre: [] });
    expect(parseVersion('1.5.0-beta.2')?.pre).toEqual(['beta', '2']);
    for (const bad of ['1.4', 'v1.4.0', '1.4.0+build', '1.4.0-', 'latest', '', '01.4.0x'])
      expect(parseVersion(bad), bad).toBeUndefined();
  });

  it('orders by semantic-versioning precedence', () => {
    const ordered = [
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0',
      '1.0.1',
      '1.10.0',
    ];
    for (let i = 0; i < ordered.length; i++)
      for (let j = 0; j < ordered.length; j++)
        expect(
          Math.sign(compareVersions(ordered[i]!, ordered[j]!)),
          `${ordered[i]} ${ordered[j]}`,
        ).toBe(Math.sign(i - j));
  });

  it('says newer only when strictly newer, and refuses what is not a version', () => {
    expect(isNewerVersion('1.4.0', '1.4.0')).toBe(false);
    expect(isNewerVersion('1.4.0', '1.3.9')).toBe(true);
    expect(isNewerVersion('1.4.0-beta.1', '1.4.0')).toBe(false);
    expect(() => compareVersions('1.4.0', 'latest')).toThrow(TypeError);
  });
});
