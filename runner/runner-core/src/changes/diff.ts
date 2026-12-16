/**
 * A unified diff of two texts, for showing what an agent turn changed. It is for reading, not for applying: the form is
 * git's (`diff --git`, `---`, `+++`, `@@`), with three lines of context. It is a line diff by the longest common
 * subsequence of what is left after the common start and end are cut off; when what is left is too large to compare it is
 * shown as one replaced block rather than taking time or memory without a bound.
 */

/** Most cells of the comparison table (about 16 MB at 4 bytes a cell). */
const MAX_CELLS = 4_000_000;

const split = (text: string): { lines: string[]; noEol: boolean } => {
  if (text === '') return { lines: [], noEol: false };
  const noEol = !text.endsWith('\n');
  const lines = text.split('\n');
  if (!noEol) lines.pop();
  return { lines, noEol };
};

type Op = { t: ' ' | '-' | '+'; line: string };

/** The edit script between two line lists. */
function script(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ t: ' ', line: a[i]! });
  const n = endA - start;
  const m = endB - start;
  if (n > 0 || m > 0) {
    if (n * m > MAX_CELLS || (n > 0 && m > 0 && n + m > 20_000)) {
      for (let i = start; i < endA; i++) ops.push({ t: '-', line: a[i]! });
      for (let j = start; j < endB; j++) ops.push({ t: '+', line: b[j]! });
    } else {
      // lcs[i][j]: the length of the longest common subsequence of a[start+i..] and b[start+j..].
      const w = m + 1;
      const lcs = new Uint32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
          lcs[i * w + j] =
            a[start + i] === b[start + j]
              ? lcs[(i + 1) * w + j + 1]! + 1
              : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (a[start + i] === b[start + j]) {
          ops.push({ t: ' ', line: a[start + i]! });
          i++;
          j++;
        } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
          ops.push({ t: '-', line: a[start + i]! });
          i++;
        } else {
          ops.push({ t: '+', line: b[start + j]! });
          j++;
        }
      }
      for (; i < n; i++) ops.push({ t: '-', line: a[start + i]! });
      for (; j < m; j++) ops.push({ t: '+', line: b[start + j]! });
    }
  }
  for (let i = endA; i < a.length; i++) ops.push({ t: ' ', line: a[i]! });
  return ops;
}

/**
 * The diff of one file. `before` or `after` is `undefined` for a file that did not exist then (added) or does not now
 * (deleted). Returns an empty string when the two are the same text.
 */
export function unifiedDiff(
  path: string,
  before: string | undefined,
  after: string | undefined,
  context = 3,
): string {
  if (before === after) return '';
  const a = split(before ?? '');
  const b = split(after ?? '');
  const ops = script(a.lines, b.lines);
  const head = [
    `diff --git a/${path} b/${path}`,
    ...(before === undefined ? ['new file mode 100644'] : []),
    ...(after === undefined ? ['deleted file mode 100644'] : []),
    `--- ${before === undefined ? '/dev/null' : `a/${path}`}`,
    `+++ ${after === undefined ? '/dev/null' : `b/${path}`}`,
  ];

  // Which operations are inside a hunk: changed lines and `context` lines around them.
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, i) => {
    if (op.t === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++)
      keep[k] = true;
  });
  const out: string[] = [...head];
  let aLine = 1;
  let bLine = 1;
  let i = 0;
  // The last line of each side lacks its newline when the text did not end with one.
  const lastA = a.lines.length;
  const lastB = b.lines.length;
  while (i < ops.length) {
    if (!keep[i]) {
      if (ops[i]!.t !== '+') aLine++;
      if (ops[i]!.t !== '-') bLine++;
      i++;
      continue;
    }
    const hunk: string[] = [];
    const startA = aLine;
    const startB = bLine;
    let countA = 0;
    let countB = 0;
    while (i < ops.length && keep[i]) {
      const op = ops[i]!;
      hunk.push(`${op.t}${op.line}`);
      if (op.t !== '+') {
        if (a.noEol && aLine === lastA) hunk.push('\\ No newline at end of file');
        aLine++;
        countA++;
      }
      if (op.t !== '-') {
        if (b.noEol && bLine === lastB && op.t === '+') hunk.push('\\ No newline at end of file');
        bLine++;
        countB++;
      }
      i++;
    }
    out.push(
      `@@ -${countA === 0 ? startA - 1 : startA},${countA} +${countB === 0 ? startB - 1 : startB},${countB} @@`,
    );
    out.push(...hunk);
  }
  return `${out.join('\n')}\n`;
}

/** A diff entry for a file that is not text, or too large to show. */
export const binaryDiff = (path: string, change: 'added' | 'modified' | 'deleted'): string =>
  [
    `diff --git a/${path} b/${path}`,
    ...(change === 'added' ? ['new file mode 100644'] : []),
    ...(change === 'deleted' ? ['deleted file mode 100644'] : []),
    `Binary files ${change === 'added' ? '/dev/null' : `a/${path}`} and ${change === 'deleted' ? '/dev/null' : `b/${path}`} differ`,
    '',
  ].join('\n');
