/**
 * A title from text a person wrote: its first non-empty line, at most `max` characters. A longer line is cut after the
 * last whole word that fits and ends in an ellipsis; a single word longer than `max` is cut where it must be.
 */
export function titleFromText(text: string | undefined, max = 80): string | undefined {
  const line = text
    ?.split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return undefined;
  // By code point, so a cut never splits a surrogate pair.
  const chars = [...line];
  if (chars.length <= max) return line;
  const head = chars.slice(0, max).join('');
  const space = head.lastIndexOf(' ');
  const kept = space > max / 2 ? head.slice(0, space) : chars.slice(0, max - 1).join('');
  return `${kept.replace(/[\s.,;:!?\-–—]+$/u, '')}…`;
}
