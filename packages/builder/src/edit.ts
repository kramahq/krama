import {
  Document,
  isMap,
  isScalar,
  isSeq,
  parse,
  parseDocument,
  visit,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';

/** A JSON value, as a pack file holds them. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
/** Where in the pack: `['agents', 'writer', 'subAgents', 0, 'hint']`. */
export type EditPath = (string | number)[];

/**
 * One change to a YAML document, by path. These are the only ways the Studio writes a pack file, and each is applied to
 * the text itself, so everything the change does not name (comments, order, quoting, spacing, keys the Studio has no
 * control for) stays byte for byte as it was written.
 */
export type TextEdit =
  /** Sets the value at a path, creating the key (and any missing parents) when it is not there. */
  | { op: 'set'; path: EditPath; value: Json }
  /** Removes a key of a mapping or an item of a list. Removing what is not there changes nothing. */
  | { op: 'remove'; path: EditPath }
  /** Adds an item to the list at `path`, at `index` (default: the end). The list is made when it is missing. */
  | { op: 'insert'; path: EditPath; index?: number; value: Json }
  /** Moves an item of the list at `path`. */
  | { op: 'move'; path: EditPath; from: number; to: number }
  /** Renames a key of the mapping at `path`, keeping its place and its value. */
  | { op: 'renameKey'; path: EditPath; from: string; to: string };

export class EditError extends Error {
  constructor(
    readonly code: 'invalid_yaml' | 'bad_path' | 'not_applied',
    message: string,
  ) {
    super(message);
    this.name = 'EditError';
  }
}

const isObject = (v: unknown): v is Record<string, Json> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isPrimitive = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** Equal as data: the order of a mapping's keys does not count, the order of a list does. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameJson(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => k in b && sameJson(a[k], b[k]));
  }
  return false;
}

// ---- the same edits on plain data: what the text must mean afterwards ---------------------------------------------

/** Reads the value at a path, or `undefined`. */
export function getAt(root: unknown, path: EditPath): Json | undefined {
  let cur: unknown = root;
  for (const seg of path) {
    if (Array.isArray(cur) && typeof seg === 'number') cur = cur[seg];
    else if (isObject(cur)) cur = cur[String(seg)];
    else return undefined;
  }
  return cur as Json | undefined;
}

/** Applies one edit to plain data and gives the result; the input is not changed. */
export function applyToData(root: Json, edit: TextEdit): Json {
  const out = clone(root);
  const parentOf = (path: EditPath, create: boolean): unknown => {
    let cur: unknown = out;
    for (let i = 0; i < path.length; i++) {
      const seg = path[i]!;
      let next: unknown = Array.isArray(cur)
        ? cur[seg as number]
        : isObject(cur)
          ? cur[String(seg)]
          : undefined;
      if (next === undefined || next === null || isPrimitive(next)) {
        if (!create) return undefined;
        next = {};
        if (Array.isArray(cur)) cur[seg as number] = next as Json;
        else if (isObject(cur)) cur[String(seg)] = next as Json;
        else throw new EditError('bad_path', `There is nothing at ${formatPath(path.slice(0, i))}`);
      }
      cur = next;
    }
    return cur;
  };
  switch (edit.op) {
    case 'set': {
      if (edit.path.length === 0) return clone(edit.value);
      const parent = parentOf(edit.path.slice(0, -1), true);
      const key = edit.path.at(-1)!;
      if (Array.isArray(parent)) {
        if (typeof key !== 'number' || key < 0 || key > parent.length)
          throw new EditError('bad_path', `${formatPath(edit.path)} is not an item of that list`);
        parent[key] = clone(edit.value);
      } else (parent as Record<string, Json>)[String(key)] = clone(edit.value);
      return out;
    }
    case 'remove': {
      const parent = parentOf(edit.path.slice(0, -1), false);
      const key = edit.path.at(-1);
      if (Array.isArray(parent) && typeof key === 'number') {
        if (key >= 0 && key < parent.length) parent.splice(key, 1);
      } else if (isObject(parent) && key !== undefined) delete parent[String(key)];
      return out;
    }
    case 'insert': {
      const holder = parentOf(edit.path.slice(0, -1), true);
      const key = edit.path.at(-1);
      if (key === undefined) throw new EditError('bad_path', 'A list needs a path');
      let list = Array.isArray(holder) ? holder[key as number] : (holder as never)[String(key)];
      if (list === undefined || list === null) {
        list = [];
        if (Array.isArray(holder)) holder[key as number] = list;
        else (holder as Record<string, Json>)[String(key)] = list;
      }
      if (!Array.isArray(list))
        throw new EditError('bad_path', `${formatPath(edit.path)} is not a list`);
      const index = Math.min(Math.max(edit.index ?? list.length, 0), list.length);
      list.splice(index, 0, clone(edit.value));
      return out;
    }
    case 'move': {
      const list = getAt(out, edit.path);
      if (!Array.isArray(list))
        throw new EditError('bad_path', `${formatPath(edit.path)} is not a list`);
      if (edit.from < 0 || edit.from >= list.length || edit.to < 0 || edit.to >= list.length)
        throw new EditError('bad_path', `${formatPath(edit.path)} has no such item`);
      const [item] = list.splice(edit.from, 1);
      list.splice(edit.to, 0, item!);
      return out;
    }
    case 'renameKey': {
      const map = edit.path.length === 0 ? out : getAt(out, edit.path);
      if (!isObject(map))
        throw new EditError('bad_path', `${formatPath(edit.path)} is not a mapping`);
      if (!(edit.from in map) || edit.from === edit.to) return out;
      if (edit.to in map)
        throw new EditError('bad_path', `${formatPath([...edit.path, edit.to])} already exists`);
      // Rebuilt in order, so the renamed key keeps its place.
      const entries = Object.entries(map).map(
        ([k, v]) => [k === edit.from ? edit.to : k, v] as const,
      );
      for (const k of Object.keys(map)) delete map[k];
      for (const [k, v] of entries) map[k] = v;
      return out;
    }
  }
}

/** `['agents','a','subAgents',0]` as `agents.a.subAgents[0]`: the same spelling the pack loader uses for its issues. */
export const formatPath = (path: readonly (string | number)[]): string =>
  path.reduce<string>(
    (out, p) => (typeof p === 'number' ? `${out}[${p}]` : out ? `${out}.${p}` : String(p)),
    '',
  );

/** The reverse of `formatPath`. */
export function parsePath(text: string): EditPath {
  const out: EditPath = [];
  for (const m of text.matchAll(/([^.[\]]+)|\[(\d+)\]/g))
    out.push(m[2] !== undefined ? Number(m[2]) : m[1]!);
  return out;
}

// ---- the edit on the text itself -----------------------------------------------------------------------------------

/** How this document is written, so what is added looks like what is there. */
interface Style {
  eol: string;
  /** Spaces per level. */
  step: number;
  /** Lists sit one step in from their key (`key:\n  - a`), not level with it. */
  indentSeq: boolean;
  /** Strings are written in double quotes. */
  quoted: boolean;
}

class Unsupported extends Error {}
const unsupported = (why: string): never => {
  throw new Unsupported(why);
};

type Ranged = Node & { range: [number, number, number] };
const ranged = (n: unknown): Ranged => {
  if (!n || typeof n !== 'object' || !Array.isArray((n as Node).range))
    return unsupported('a node without a position');
  return n as Ranged;
};

const lineStart = (text: string, pos: number): number => text.lastIndexOf('\n', pos - 1) + 1;
/** The start of the line after the one `pos` ends on; `pos` itself when it already is a line start. */
const afterLine = (text: string, pos: number): number => {
  if (pos > 0 && text[pos - 1] === '\n') return pos;
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl + 1;
};
const col = (text: string, pos: number): number => pos - lineStart(text, pos);
const blank = (s: string): boolean => /^[ \t\r\n]*$/.test(s);

function styleOf(text: string, doc: Document): Style {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let step = 0;
  let indentSeq: boolean | undefined;
  let quoted = 0;
  let plain = 0;
  visit(doc, {
    Pair(_, pair) {
      const key = pair.key as Node | null;
      const value = pair.value as Node | null;
      if (!key?.range || !value?.range) return;
      const kc = col(text, key.range[0]);
      if (isMap(value) && !value.flow && value.items[0]) {
        const first = (value.items[0] as Pair<Node>).key;
        const d = first?.range ? col(text, first.range[0]) - kc : 0;
        if (d > 0 && (step === 0 || d < step) && lineStart(text, first!.range![0]) > key.range[0])
          step = d;
      }
      if (isSeq(value) && !value.flow && value.items[0] && indentSeq === undefined) {
        const dash = dashOf(text, value.items[0] as Node);
        if (dash !== undefined) indentSeq = col(text, dash) > kc;
      }
      if (isScalar(value) && typeof value.value === 'string') {
        if (value.type === 'QUOTE_DOUBLE') quoted++;
        else if (value.type === 'PLAIN') plain++;
      }
    },
  });
  return { eol, step: step || 2, indentSeq: indentSeq ?? true, quoted: quoted > plain };
}

/** Where the `-` of a block list item is, when the item starts the line. */
function dashOf(text: string, item: Node | null): number | undefined {
  if (!item?.range) return undefined;
  const start = lineStart(text, item.range[0]);
  const lead = text.slice(start, item.range[0]);
  const m = /^([ \t]*)-[ \t]+$/.exec(lead);
  return m ? start + m[1]!.length : undefined;
}

const PLAIN_SAFE = /^[A-Za-z0-9_./@()+$][A-Za-z0-9 _./@()+$'-]*$/;
const LOOKS_TYPED =
  /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d[\d_]*)?(?:\.\d*)?(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|\.inf|\.nan|\d{4}-\d\d-\d\d.*)$/i;

/** A character that only a double-quoted scalar can carry: a control character or a Unicode line separator. */
const hasControl = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
};

/** A string as a one-line YAML scalar, in the style it replaces when that style can carry it. */
function inlineString(value: string, prefer: Scalar['type'] | undefined, quoted: boolean): string {
  const dq = JSON.stringify(value);
  if (hasControl(value)) return dq;
  if (prefer === 'QUOTE_SINGLE') return `'${value.replace(/'/g, "''")}'`;
  if (prefer === 'QUOTE_DOUBLE' || (prefer === undefined && quoted)) return dq;
  const safe =
    value.length > 0 &&
    PLAIN_SAFE.test(value) &&
    !/\s$/.test(value) &&
    !/ {2}/.test(value) &&
    !LOOKS_TYPED.test(value);
  return safe ? value : dq;
}

/** A string as a literal block (`|`), its lines indented by `indent` spaces. */
function literalBlock(value: string, indent: number, eol: string): string {
  if (value.includes('\r')) unsupported('a carriage return in a block');
  const lines = value.split('\n');
  if (/^[ \t]/.test(lines[0] ?? '') || lines[0] === '') unsupported('a block that starts indented');
  let chomp: string;
  if (value.endsWith('\n\n')) chomp = '+';
  else if (value.endsWith('\n')) chomp = '';
  else chomp = '-';
  if (value.endsWith('\n')) lines.pop();
  const pad = ' '.repeat(indent);
  return `|${chomp}${eol}${lines.map((l) => (l === '' ? '' : pad + l)).join(eol)}${eol}`;
}

function styled(value: Json): Document {
  const doc = new Document(value);
  visit(doc, {
    Scalar(key, node) {
      if (key !== 'key' && typeof node.value === 'string' && node.value.includes('\n'))
        node.type = 'BLOCK_LITERAL';
    },
  });
  return doc;
}

const toText = (doc: Document, style: Style): string =>
  doc.toString({
    indent: style.step,
    indentSeq: style.indentSeq,
    lineWidth: 0,
    defaultStringType: style.quoted ? 'QUOTE_DOUBLE' : 'PLAIN',
    defaultKeyType: 'PLAIN',
  });

/** Block text for a value, every line indented by `indent`, ending in a line break. */
function blockText(value: Json, indent: number, style: Style): string {
  const pad = ' '.repeat(indent);
  return toText(styled(value), style)
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => (l === '' ? '' : pad + l))
    .join(style.eol)
    .concat(style.eol);
}

function flowText(value: Json, style: Style): string {
  const doc = new Document(value);
  visit(doc, {
    Collection(_, node) {
      node.flow = true;
    },
  });
  return toText(doc, style).replace(/\n$/, '');
}

interface Splice {
  start: number;
  end: number;
  text: string;
}

function nodeAt(doc: Document, path: EditPath): Node | null | undefined {
  let cur: Node | null | undefined = doc.contents as Node | null;
  for (const seg of path) {
    if (isMap(cur)) {
      const pair = findPair(cur, String(seg));
      if (!pair) return undefined;
      cur = pair.value as Node | null;
    } else if (isSeq(cur) && typeof seg === 'number') {
      if (seg < 0 || seg >= cur.items.length) return undefined;
      cur = cur.items[seg] as Node | null;
    } else return undefined;
  }
  return cur;
}

const findPair = (map: YAMLMap, key: string): Pair<Node, Node | null> | undefined =>
  map.items.find((p) => isScalar(p.key) && String(p.key.value) === key) as
    Pair<Node, Node | null> | undefined;

const isNullNode = (n: Node | null | undefined): boolean =>
  n === null || (isScalar(n) && (n.value === null || n.value === undefined));

/** Where a pair of a block mapping starts and ends in the text, and the column its key sits at. */
function pairExtent(
  text: string,
  pair: Pair<Node, Node | null>,
): { start: number; end: number; keyCol: number; ownLine: boolean } {
  const key = ranged(pair.key);
  const ls = lineStart(text, key.range[0]);
  const ownLine = blank(text.slice(ls, key.range[0]));
  const value = pair.value;
  let end: number;
  if (value?.range) end = afterLine(text, Math.max(value.range[1], key.range[1]));
  else end = afterLine(text, key.range[1]);
  return { start: ownLine ? ls : key.range[0], end, keyCol: key.range[0] - ls, ownLine };
}

function pairText(
  key: string,
  value: Json,
  keyCol: number,
  ownLine: boolean,
  style: Style,
): string {
  const block = blockText({ [key]: value }, keyCol, style);
  return ownLine ? block : block.slice(keyCol);
}

function replaceScalar(
  text: string,
  node: Scalar,
  value: string | number | boolean | null,
  ctx: { inFlow: boolean; keyCol?: number },
  style: Style,
): Splice {
  const r = ranged(node).range;
  if (typeof value !== 'string')
    return { start: r[0], end: r[1], text: value === null ? 'null' : String(value) };
  if (node.type === 'BLOCK_FOLDED') return unsupported('a folded block');
  if (node.type === 'BLOCK_LITERAL') {
    const header = /^\|([^\r\n]*)/.exec(text.slice(r[0], r[1]))?.[1] ?? '';
    if (/\d/.test(header)) return unsupported('a block with an indentation indicator');
    if (value === '') return unsupported('an empty block');
    const body = text.slice(r[0], r[1]).split(/\r?\n/).slice(1);
    const first = body.find((l) => l.trim() !== '');
    const indent = first
      ? /^ */.exec(first)![0].length
      : ctx.keyCol !== undefined
        ? ctx.keyCol + style.step
        : unsupported('an empty block with no key');
    // A block's text runs to the end of its last line; what follows the block is not part of the node.
    const end = text[r[1] - 1] === '\n' ? r[1] : afterLine(text, r[1]);
    return { start: r[0], end, text: literalBlock(value, indent, style.eol) };
  }
  if (value.includes('\n') && !ctx.inFlow && ctx.keyCol !== undefined && !/^[ \t\n]/.test(value)) {
    const end = afterLine(text, r[1]);
    // A comment after the old value would be lost with the line: leave that case to the careful path.
    if (!blank(text.slice(r[1], end))) return unsupported('a comment after the value');
    return {
      start: r[0],
      end,
      text: literalBlock(value, ctx.keyCol + style.step, style.eol),
    };
  }
  let out = inlineString(value, node.type ?? undefined, style.quoted);
  if (ctx.inFlow && !/^["']/.test(out) && /[,[\]{}]/.test(out)) out = JSON.stringify(value);
  return { start: r[0], end: r[1], text: out };
}

/** The splice that carries out one edit, or `Unsupported` when the careful path has to do it. */
function spliceFor(text: string, doc: Document, edit: TextEdit, style: Style): Splice | undefined {
  const root = doc.contents as Node | null;
  if (!isMap(root) || root.flow) return unsupported('a document that is not a block mapping');

  const setIn = (path: EditPath, value: Json): Splice | undefined => {
    if (path.length === 0) return unsupported('replacing the whole document');
    const parentPath = path.slice(0, -1);
    const key = path.at(-1)!;
    const parent = nodeAt(doc, parentPath);
    // A parent that is missing or holds nothing (`secrets:`) is made, with the value inside it.
    if (parent === undefined || isNullNode(parent) || (isScalar(parent) && parentPath.length > 0)) {
      if (parentPath.length === 0) return unsupported('an empty document');
      return setIn(parentPath, typeof key === 'number' ? [value] : { [key]: value });
    }
    if (isMap(parent)) {
      const pair = findPair(parent, String(key));
      if (parent.flow) {
        if (pair && isScalar(pair.value) && isPrimitive(value) && pair.value.range)
          return replaceScalar(text, pair.value, value, { inFlow: true }, style);
        if (parent.items.length === 0 && parentPath.length > 0)
          return setIn(parentPath, { [String(key)]: value });
        const r = ranged(parent).range;
        const next = { ...(parent.toJSON() as Record<string, Json>), [String(key)]: value };
        return { start: r[0], end: r[1], text: flowText(next, style) };
      }
      if (pair) {
        const old = pair.value;
        const ext = pairExtent(text, pair);
        if (isScalar(old) && old.range && !isNullNode(old) && isPrimitive(value))
          return replaceScalar(text, old, value, { inFlow: false, keyCol: ext.keyCol }, style);
        return {
          start: ext.start,
          end: ext.end,
          text: pairText(String(key), value, ext.keyCol, ext.ownLine, style),
        };
      }
      const last = parent.items.at(-1) as Pair<Node, Node | null> | undefined;
      if (!last) return unsupported('an empty block mapping');
      const first = pairExtent(text, parent.items[0] as Pair<Node, Node | null>);
      const at = pairExtent(text, last).end;
      const lead = at === text.length && !text.endsWith('\n') ? style.eol : '';
      return {
        start: at,
        end: at,
        text: lead + pairText(String(key), value, first.keyCol, true, style),
      };
    }
    if (isSeq(parent) && typeof key === 'number') {
      const item = parent.items[key] as Node | null | undefined;
      if (key === parent.items.length) return insertIn(parentPath, key, value);
      if (item === undefined) return unsupported('no such item');
      if (isScalar(item) && item.range && isPrimitive(value) && !isNullNode(item))
        return replaceScalar(text, item, value, { inFlow: !!parent.flow }, style);
      if (parent.flow) {
        const r = ranged(parent).range;
        const next = parent.toJSON() as Json[];
        next[key] = value;
        return { start: r[0], end: r[1], text: flowText(next, style) };
      }
      const ext = itemExtent(text, item);
      return { start: ext.start, end: ext.end, text: blockText([value], ext.dashCol, style) };
    }
    return unsupported('a parent that is neither a mapping nor a list');
  };

  const itemExtent = (
    t: string,
    item: Node | null,
  ): { start: number; end: number; dashCol: number } => {
    const dash = dashOf(t, item);
    if (dash === undefined || !item?.range) return unsupported('a list item that shares its line');
    return {
      start: lineStart(t, dash),
      end: afterLine(t, item.range[1]),
      dashCol: col(t, dash),
    };
  };

  const insertIn = (path: EditPath, index: number | undefined, value: Json): Splice | undefined => {
    const list = nodeAt(doc, path);
    if (list === undefined || isNullNode(list)) return setIn(path, [value]);
    if (!isSeq(list)) return unsupported('not a list');
    const at = Math.min(Math.max(index ?? list.items.length, 0), list.items.length);
    if (list.flow) {
      if (list.items.length === 0) return setIn(path, [value]);
      const r = ranged(list).range;
      const next = list.toJSON() as Json[];
      next.splice(at, 0, value);
      return { start: r[0], end: r[1], text: flowText(next, style) };
    }
    const first = itemExtent(text, list.items[0] as Node | null);
    const pos =
      at < list.items.length
        ? itemExtent(text, list.items[at] as Node | null).start
        : itemExtent(text, list.items.at(-1) as Node | null).end;
    const lead = pos === text.length && !text.endsWith('\n') ? style.eol : '';
    return { start: pos, end: pos, text: lead + blockText([value], first.dashCol, style) };
  };

  switch (edit.op) {
    case 'set':
      return setIn(edit.path, edit.value);
    case 'insert':
      return insertIn(edit.path, edit.index, edit.value);
    case 'remove': {
      if (edit.path.length === 0) return unsupported('removing the whole document');
      const parentPath = edit.path.slice(0, -1);
      const key = edit.path.at(-1)!;
      const parent = nodeAt(doc, parentPath);
      if (isMap(parent)) {
        const pair = findPair(parent, String(key));
        if (!pair) return undefined;
        if (parent.flow || parent.items.length === 1) {
          if (parentPath.length === 0) return unsupported('emptying the document');
          const next = { ...(parent.toJSON() as Record<string, Json>) };
          delete next[String(key)];
          if (!parent.flow) return setIn(parentPath, next);
          const r = ranged(parent).range;
          return { start: r[0], end: r[1], text: flowText(next, style) };
        }
        const ext = pairExtent(text, pair);
        if (!ext.ownLine) return unsupported('a key that shares its line');
        return { start: ext.start, end: ext.end, text: '' };
      }
      if (isSeq(parent) && typeof key === 'number') {
        if (key < 0 || key >= parent.items.length) return undefined;
        if (parent.flow || parent.items.length === 1) {
          const next = parent.toJSON() as Json[];
          next.splice(key, 1);
          if (!parent.flow) return setIn(parentPath, next);
          const r = ranged(parent).range;
          return { start: r[0], end: r[1], text: flowText(next, style) };
        }
        const ext = itemExtent(text, parent.items[key] as Node | null);
        return { start: ext.start, end: ext.end, text: '' };
      }
      return undefined;
    }
    case 'move': {
      const list = nodeAt(doc, edit.path);
      if (!isSeq(list) || list.flow) return unsupported('moving in a list that is not a block');
      if (edit.from === edit.to) return undefined;
      // Both items are rewritten in one splice: the text between the two ends, with the moved item's own bytes.
      const exts = list.items.map((i) => itemExtent(text, i as Node | null));
      const order = exts.map((_, i) => i);
      const [moved] = order.splice(edit.from, 1);
      order.splice(edit.to, 0, moved!);
      const lo = Math.min(edit.from, edit.to);
      const hi = Math.max(edit.from, edit.to);
      const piece = (i: number): string => {
        const s = text.slice(exts[i]!.start, exts[i]!.end);
        return s.endsWith('\n') ? s : s + style.eol;
      };
      return {
        start: exts[lo]!.start,
        end: exts[hi]!.end,
        text: order
          .slice(lo, hi + 1)
          .map(piece)
          .join(''),
      };
    }
    case 'renameKey': {
      const map = nodeAt(doc, edit.path);
      if (!isMap(map)) return unsupported('not a mapping');
      const pair = findPair(map, edit.from);
      if (!pair || edit.from === edit.to) return undefined;
      const k = ranged(pair.key).range;
      const keyText = inlineString(edit.to, (pair.key as Scalar).type ?? undefined, false);
      return { start: k[0], end: k[1], text: keyText };
    }
  }
}

function parseOrThrow(text: string): { doc: Document; data: Json } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new EditError('invalid_yaml', `The file is not valid YAML: ${doc.errors[0]!.message}`);
  return { doc, data: (doc.toJS() ?? null) as Json };
}

/** The same edit through the YAML library's own document model: always right, not always minimal. */
function carefulEdit(text: string, edit: TextEdit, style: Style): string {
  const doc = parseDocument(text);
  const node = (v: Json) => styled(v).contents;
  switch (edit.op) {
    case 'set':
      doc.setIn(edit.path, node(edit.value));
      break;
    case 'remove':
      doc.deleteIn(edit.path);
      break;
    case 'insert': {
      const list = doc.getIn(edit.path, true);
      if (isSeq(list)) list.items.splice(edit.index ?? list.items.length, 0, node(edit.value));
      else doc.setIn(edit.path, node([edit.value]));
      break;
    }
    case 'move': {
      const list = doc.getIn(edit.path, true) as YAMLSeq;
      const [item] = list.items.splice(edit.from, 1);
      list.items.splice(edit.to, 0, item);
      break;
    }
    case 'renameKey': {
      const map = (edit.path.length ? doc.getIn(edit.path, true) : doc.contents) as YAMLMap;
      const pair = findPair(map, edit.from);
      if (pair) pair.key = doc.createNode(edit.to) as Node;
      break;
    }
  }
  const out = doc.toString({ indent: style.step, indentSeq: style.indentSeq, lineWidth: 0 });
  return style.eol === '\n' ? out : out.replace(/\r?\n/g, style.eol);
}

export interface EditResult {
  text: string;
  /**
   * `false` when an edit could not be made on the text alone and the file was written again by the YAML library:
   * the meaning is right, but lines the edit did not name may have been re-spaced or re-quoted.
   */
  exact: boolean;
}

/**
 * Applies edits to a YAML text, one after another. Each is first made on the text, touching only the lines it names, and
 * the result is read back and compared with what the edit means; when that does not hold (a shape of YAML this does not
 * splice), the edit is made through the YAML library instead. Either way the text returned means exactly the edits.
 */
export function applyTextEdits(text: string, edits: readonly TextEdit[]): EditResult {
  let current = text;
  let exact = true;
  for (const edit of edits) {
    const { doc, data } = parseOrThrow(current);
    const want = applyToData(data, edit);
    if (sameJson(want, data)) continue;
    const style = styleOf(current, doc);
    let next: string | undefined;
    try {
      const s = spliceFor(current, doc, edit, style);
      if (s) {
        const candidate = current.slice(0, s.start) + s.text + current.slice(s.end);
        const back = parseDocument(candidate);
        if (back.errors.length === 0 && sameJson(back.toJS() ?? null, want)) next = candidate;
      }
    } catch (e) {
      if (!(e instanceof Unsupported) && !(e instanceof EditError)) throw e;
    }
    if (next === undefined) {
      exact = false;
      next = carefulEdit(current, edit, style);
      if (!sameJson(parse(next) ?? null, want))
        throw new EditError(
          'not_applied',
          `The change at ${formatPath('path' in edit ? edit.path : [])} could not be written to the file`,
        );
    }
    current = next;
  }
  return { text: current, exact };
}
