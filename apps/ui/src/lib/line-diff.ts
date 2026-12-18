/** One line of a comparison: the same in both, only in the old text, or only in the new. */
export interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

/** A row to show: a line, or a run of unchanged lines folded away. */
export type DiffRow = DiffLine | { kind: 'fold'; count: number };

/**
 * Two texts compared line by line with a longest common subsequence. Texts here are instructions and small files, so
 * the plain table is enough; past a size where it would be slow, the middle is shown as all removed then all added.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  // Lines the two share at the start and the end need no table.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ kind: 'same', text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ kind: 'same', text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const n = x.length;
  const m = y.length;
  let middle: DiffLine[];
  if (n * m > 4_000_000) {
    middle = [
      ...x.map((text): DiffLine => ({ kind: 'removed', text })),
      ...y.map((text): DiffLine => ({ kind: 'added', text })),
    ];
  } else {
    // lcs[i][j]: the length of the longest common subsequence of x[i..] and y[j..].
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i]![j] =
          x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    middle = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        middle.push({ kind: 'same', text: x[i]! });
        i++;
        j++;
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        middle.push({ kind: 'removed', text: x[i++]! });
      } else {
        middle.push({ kind: 'added', text: y[j++]! });
      }
    }
    while (i < n) middle.push({ kind: 'removed', text: x[i++]! });
    while (j < m) middle.push({ kind: 'added', text: y[j++]! });
  }
  return [...head, ...middle, ...tail];
}

/**
 * Folds long runs of unchanged lines, keeping `context` lines next to each change. A run is folded only when that hides
 * more than one line; folding one line away would take as much room as showing it.
 */
export function foldSame(lines: readonly DiffLine[], context = 2): DiffRow[] {
  const out: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== 'same') {
      out.push(lines[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]!.kind === 'same') j++;
    const run = lines.slice(i, j);
    const keepBefore = i === 0 ? 0 : context;
    const keepAfter = j === lines.length ? 0 : context;
    const hidden = run.length - keepBefore - keepAfter;
    if (hidden > 1) {
      out.push(...run.slice(0, keepBefore));
      out.push({ kind: 'fold', count: hidden });
      out.push(...run.slice(run.length - keepAfter));
    } else {
      out.push(...run);
    }
    i = j;
  }
  return out;
}
