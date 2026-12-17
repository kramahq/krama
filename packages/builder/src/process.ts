/**
 * How the work goes is not a field of a pack: it is what the lead's instructions say (PACK-FORMAT, "the pack holds no
 * methodology"). This reads the two things a person asks of those instructions, the order of the work and where the lead
 * stops for a person, and writes them back line by line, so every line it was not asked to change stays as it was.
 */

export interface ReadStep {
  index: number;
  text: string;
  /** Whether the step itself has the lead ask a person. */
  asks: boolean;
}

export interface ReadStop {
  index: number;
  text: string;
  section?: string;
  /** A list item of its own, outside the steps. */
  standalone: boolean;
  /** It names the tool that asks a person; otherwise only its wording suggests it. */
  certain: boolean;
}

export interface ReadProcess {
  steps: ReadStep[];
  stops: ReadStop[];
}

interface Item {
  /** First and one-past-last line. */
  start: number;
  end: number;
  ordered: boolean;
  /** The text before the content on the first line: `1. `, `- `. */
  marker: string;
  text: string;
  section?: string;
}

interface Parsed {
  lines: string[];
  eol: string;
  trailing: boolean;
  items: Item[];
  /** Runs of items that follow each other: each is one list. */
  lists: Item[][];
  headings: { line: number; text: string }[];
}

const HEADING = /^#{1,6}\s+(.*?)\s*#*\s*$/;
const ITEM = /^(\d+[.)]|[-*+])(\s+)(.*)$/;
const ASKS_TOOL = /request_decision/;
const ASKS_WORDS =
  /\b(?:ask|asks|asking)\s+(?:a|the)\s+(?:person|human|user|requester)\b|\b(?:person|human|user)(?:'s)?\s+(?:approval|approves|must approve|sign[- ]off)\b|\bwait for (?:a|the) (?:person|human)\b/i;
const STOP_HEADING =
  /\b(?:people|person|persons|human|humans|gates?|approv\w*|decide\w*|decision\w*|sign[- ]off)\b/i;
const STEPS_HEADING = /how (?:to|you) work|process|steps|workflow|order of (?:the )?work|method/i;

function parse(text: string): Parsed {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const trailing = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (trailing) lines.pop();
  const items: Item[] = [];
  const headings: Parsed['headings'] = [];
  let section: string | undefined;
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const h = HEADING.exec(line);
    if (h) {
      section = h[1];
      headings.push({ line: i, text: h[1]! });
      continue;
    }
    const m = ITEM.exec(line);
    if (!m) continue;
    // What follows and is indented (or is a wrapped line before a blank one) belongs to the item.
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end]!;
      if (/^\s+\S/.test(next)) end++;
      else if (
        next.trim() === '' &&
        end + 1 < lines.length &&
        /^\s+\S/.test(lines[end + 1]!) &&
        !ITEM.test(lines[end + 1]!)
      )
        end++;
      else break;
    }
    const body = [m[3]!, ...lines.slice(i + 1, end).map((l) => l.replace(/^\s+/, ''))];
    items.push({
      start: i,
      end,
      ordered: /\d/.test(m[1]!),
      marker: m[1]! + m[2]!,
      text: body.join('\n').trim(),
      ...(section !== undefined ? { section } : {}),
    });
    i = end - 1;
  }
  const lists: Item[][] = [];
  for (const item of items) {
    const last = lists.at(-1);
    const prev = last?.at(-1);
    const gap = prev ? lines.slice(prev.end, item.start) : [];
    if (prev && prev.ordered === item.ordered && gap.every((l) => l.trim() === ''))
      last!.push(item);
    else lists.push([item]);
  }
  return { lines, eol, trailing, items, lists, headings };
}

const join = (p: Parsed, lines: string[]): string => lines.join(p.eol) + (p.trailing ? p.eol : '');

/** The list that is the order of work: the one under a heading about how to work, else the first numbered one. */
function stepsList(p: Parsed): Item[] | undefined {
  return (
    p.lists.find((l) => l[0]!.section !== undefined && STEPS_HEADING.test(l[0]!.section)) ??
    p.lists.find((l) => l[0]!.ordered)
  );
}

interface Located extends ReadStop {
  item?: Item;
}

function locateStops(p: Parsed): Located[] {
  const steps = new Set(stepsList(p) ?? []);
  const inItem = new Map<number, Item>();
  for (const item of p.items) for (let l = item.start; l < item.end; l++) inItem.set(l, item);
  // The instructions cut at their headings: each part with its lines and the list items in it.
  const bounds = [{ line: -1, text: undefined as string | undefined }, ...p.headings];
  const parts = bounds.map((h, i) => {
    const end = bounds[i + 1]?.line ?? p.lines.length;
    const lines = [...Array(end - h.line - 1).keys()].map((k) => h.line + 1 + k);
    return {
      heading: h.text,
      lines,
      items: p.items.filter((it) => it.start > h.line && it.start < end && !steps.has(it)),
    };
  });
  const found: Omit<Located, 'index' | 'line'>[] = [];
  const at = new Map<object, number>();
  const add = (line: number, s: Omit<Located, 'index' | 'line'>): void => {
    found.push(s);
    at.set(s, line);
  };
  const scan = (re: RegExp, certain: boolean): void => {
    for (const part of parts) {
      const section = part.heading !== undefined ? { section: part.heading } : {};
      const text = part.lines.map((l) => p.lines[l]!).join('\n');
      // A part whose heading says it is about people deciding: each of its points is a place a person is asked.
      const about = part.heading !== undefined && STOP_HEADING.test(part.heading) && re.test(text);
      const own = part.items.filter((it) => about || re.test(it.text));
      for (const item of own)
        add(item.start, { text: item.text, standalone: true, certain, item, ...section });
      for (const item of p.items)
        if (
          steps.has(item) &&
          item.start > (part.lines[0] ?? 0) - 1 &&
          part.lines.includes(item.start) &&
          re.test(item.text)
        )
          add(item.start, { text: item.text, standalone: false, certain, item, ...section });
      // Running text that asks a person counts when no point of the same part already says it.
      if (own.length === 0)
        for (const l of part.lines)
          if (!inItem.has(l) && re.test(p.lines[l]!))
            add(l, { text: p.lines[l]!.trim(), standalone: false, certain, ...section });
    }
  };
  scan(ASKS_TOOL, true);
  if (found.length === 0) scan(ASKS_WORDS, false);
  return found.sort((x, y) => at.get(x)! - at.get(y)!).map((s, index) => ({ ...s, index }));
}

/** The order of work and the places a person is asked, as the lead's instructions give them. */
export function readProcess(instructions: string): ReadProcess {
  const p = parse(instructions);
  const asks = ASKS_TOOL.test(instructions) ? ASKS_TOOL : ASKS_WORDS;
  const steps = (stepsList(p) ?? []).map((item, index) => ({
    index,
    text: item.text,
    asks: asks.test(item.text),
  }));
  return {
    steps,
    stops: locateStops(p).map((s) => ({
      index: s.index,
      text: s.text,
      standalone: s.standalone,
      certain: s.certain,
      ...(s.section !== undefined ? { section: s.section } : {}),
    })),
  };
}

const itemLines = (marker: string, text: string): string[] => {
  const pad = ' '.repeat(marker.length);
  return text
    .trim()
    .split(/\r?\n/)
    .map((l, i) => (i === 0 ? marker + l : l.trim() === '' ? '' : pad + l));
};

/**
 * The instructions with their order of work replaced by `steps`. A step whose text is unchanged keeps its own lines; an
 * ordered list is numbered again. With no list to replace, a "How to work" section is added at the end.
 */
export function writeSteps(instructions: string, steps: readonly string[]): string {
  const p = parse(instructions);
  const list = stepsList(p);
  if (!list) {
    if (steps.length === 0) return instructions;
    const body = steps.flatMap((s, i) => itemLines(`${i + 1}. `, s));
    const head = p.lines.length && p.lines.at(-1)!.trim() !== '' ? [''] : [];
    return join({ ...p, trailing: true }, [...p.lines, ...head, '## How to work', '', ...body]);
  }
  const ordered = list[0]!.ordered;
  const pool = [...list];
  const style = /^\d+([.)])(\s+)/.exec(list[0]!.marker);
  const out: string[] = [];
  steps.forEach((text, i) => {
    const marker = ordered ? `${i + 1}${style?.[1] ?? '.'}${style?.[2] ?? ' '}` : list[0]!.marker;
    const at = pool.findIndex((it) => it.text === text.trim());
    const kept = at >= 0 ? pool.splice(at, 1)[0]! : undefined;
    if (kept) {
      const raw = p.lines.slice(kept.start, kept.end);
      raw[0] = marker + raw[0]!.slice(kept.marker.length);
      out.push(...raw);
    } else out.push(...itemLines(marker, text));
  });
  const first = list[0]!.start;
  const last = list.at(-1)!.end;
  return join(p, [...p.lines.slice(0, first), ...out, ...p.lines.slice(last)]);
}

export class ProcessError extends Error {}

/** A stop as a line of instructions: when, the tool that asks, and what the person is asked. */
export const stopLine = (when: string, ask: string): string =>
  `${when.trim().replace(/[.:]$/, '')}: call \`request_decision\` and ask the person ${ask
    .trim()
    .replace(/^to\s+/i, 'to ')
    .replace(/\.$/, '')}. Do not go on until they answer.`;

/** The instructions with one more place where the lead stops for a person. */
export function addStop(instructions: string, when: string, ask: string): string {
  const p = parse(instructions);
  const text = stopLine(when, ask);
  const own = locateStops(p).filter((s) => s.standalone && s.item);
  if (own.length > 0) {
    const after = own.at(-1)!.item!;
    return join(p, [
      ...p.lines.slice(0, after.end),
      ...itemLines(after.ordered ? '- ' : after.marker, text),
      ...p.lines.slice(after.end),
    ]);
  }
  // A section of its own, right after the order of work when there is one.
  const list = stepsList(p);
  const at = list ? list.at(-1)!.end : p.lines.length;
  const before = p.lines.slice(0, at);
  const after = p.lines.slice(at);
  const block = [
    ...(before.length && before.at(-1)!.trim() !== '' ? [''] : []),
    '## Where a person decides',
    '',
    ...itemLines('- ', text),
    ...(after.length && after[0]!.trim() !== '' ? [''] : []),
  ];
  return join({ ...p, trailing: p.trailing || after.length === 0 }, [
    ...before,
    ...block,
    ...after,
  ]);
}

function ownStop(p: Parsed, index: number): Item {
  const stop = locateStops(p)[index];
  if (!stop) throw new ProcessError('There is no such stop in the instructions');
  if (!stop.standalone || !stop.item)
    throw new ProcessError(
      'This stop is part of a step or a paragraph of the instructions. Change it there.',
    );
  return stop.item;
}

export function setStop(instructions: string, index: number, text: string): string {
  const p = parse(instructions);
  const item = ownStop(p, index);
  return join(p, [
    ...p.lines.slice(0, item.start),
    ...itemLines(item.marker, text),
    ...p.lines.slice(item.end),
  ]);
}

export function removeStop(instructions: string, index: number): string {
  const p = parse(instructions);
  const item = ownStop(p, index);
  let start = item.start;
  let end = item.end;
  // A heading left with nothing under it goes too.
  const prevText = (() => {
    let i = start - 1;
    while (i >= 0 && p.lines[i]!.trim() === '') i--;
    return i;
  })();
  let next = end;
  while (next < p.lines.length && p.lines[next]!.trim() === '') next++;
  const alone =
    prevText >= 0 &&
    HEADING.test(p.lines[prevText]!) &&
    (next >= p.lines.length || HEADING.test(p.lines[next]!));
  if (alone) {
    start = prevText;
    end = next;
    while (start > 0 && p.lines[start - 1]!.trim() === '' && end >= p.lines.length) start--;
  }
  return join(p, [...p.lines.slice(0, start), ...p.lines.slice(end)]);
}
