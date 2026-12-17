import { describe, expect, it } from 'vitest';
import { mapUsageSummary, rawJson } from '../../src/domain/signals.js';

describe('rawJson', () => {
  it('stays valid JSON with every key when a payload is too long', () => {
    const raw = rawJson({ output: 'x'.repeat(20_000), itemId: 'toolu_1', status: 'completed' })!;
    expect(raw.length).toBeLessThanOrEqual(2000);
    expect(JSON.parse(raw)).toMatchObject({ itemId: 'toolu_1', status: 'completed' });
    expect(JSON.parse(raw).output).toMatch(/^x+… \(\d+ more\)$/);
  });
  it('leaves a short payload alone', () => {
    expect(rawJson({ a: 1 })).toBe('{"a":1}');
  });
});

describe('mapUsageSummary', () => {
  it('counts Anthropic cache tokens, which are reported beside the input', () => {
    expect(
      mapUsageSummary({
        input_tokens: 4,
        cache_creation_input_tokens: 20890,
        cache_read_input_tokens: 19830,
        output_tokens: 1349,
      })?.usage,
    ).toEqual([{ unit: 'tokens', quantity: 42073 }]);
  });
  it('does not count cached tokens twice when they are inside the input', () => {
    expect(
      mapUsageSummary({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 50 })?.usage,
    ).toEqual([{ unit: 'tokens', quantity: 1050 }]);
  });
});
