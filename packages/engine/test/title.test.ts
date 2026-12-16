import { describe, expect, it } from 'vitest';
import { titleFromText } from '../src/domain/title.js';

describe('titleFromText', () => {
  it('keeps a short request as it is', () => {
    expect(titleFromText('Ship the retry fix')).toBe('Ship the retry fix');
  });

  it('cuts at a word boundary and says so with an ellipsis', () => {
    expect(
      titleFromText(
        "Make a 4 slide deck on our support team's Q3 results for the leadership team. Facts: tickets rose.",
      ),
    ).toBe("Make a 4 slide deck on our support team's Q3 results for the leadership team…");
  });

  it('takes the first line that has anything on it', () => {
    expect(titleFromText('\n\n  Fix the   login bug\nmore detail')).toBe('Fix the login bug');
  });

  it('cuts a single very long word, without splitting a surrogate pair', () => {
    expect(titleFromText('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(titleFromText('😀'.repeat(20), 10)).toBe(`${'😀'.repeat(9)}…`);
  });

  it('has nothing to say about empty text', () => {
    expect(titleFromText(undefined)).toBeUndefined();
    expect(titleFromText('  \n ')).toBeUndefined();
  });
});
