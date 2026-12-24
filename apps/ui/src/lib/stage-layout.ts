/**
 * Where everyone sits on the stage, as a conversation read left to right: You on the left, the lead in the middle, the
 * other agents fanned out on the right. Pure numbers, so the picture can be checked without drawing it.
 */
export const VIEW = { W: 900, H: 300 } as const;
export interface View {
  W: number;
  H: number;
}
/** The stage on a phone is tall and narrow: You and the lead on top, the others in rows of three below. */
const TALL_W = 360;
const TALL_TOP = 246;
/** Rows stand far enough apart for a bubble between them; past six agents the stage would get too tall for that. */
const tallRow = (workers: number) => (workers <= 6 ? 156 : 100);
export const tallView = (workers: number): View => ({
  W: TALL_W,
  H: TALL_TOP + Math.max(0, Math.ceil(workers / 3) - 1) * tallRow(workers) + 26 + 40 + 14,
});
/** The view box a layout is drawn in. */
export const viewFor = (workers: number, tall: boolean): View => (tall ? tallView(workers) : VIEW);
/** The space between a node's edge and the end of a line. */
export const GAP = 3;

export type SpotKind = 'you' | 'lead' | 'worker';
export interface Spot {
  id: string;
  kind: SpotKind;
  x: number;
  y: number;
  r: number;
}
export interface Point {
  x: number;
  y: number;
}

const CY = 140;
const SPREAD = (65 * Math.PI) / 180;

export function layoutStage(
  leadId: string,
  youId: string,
  workerIds: readonly string[],
  tall = false,
): Spot[] {
  const n = workerIds.length;
  if (tall) {
    // Rows of three, a label-width and a half apart; the lead's line to a far row passes behind the nodes before it.
    const spots: Spot[] = [
      { id: youId, kind: 'you', x: 0.22 * TALL_W, y: 70, r: 28 },
      { id: leadId, kind: 'lead', x: 0.7 * TALL_W, y: 78, r: 36 },
    ];
    workerIds.forEach((id, i) => {
      const inRow = Math.min(3, n - Math.floor(i / 3) * 3);
      const slot = i % 3;
      // A short last row is centred.
      const x = TALL_W / 2 + (slot - (inRow - 1) / 2) * 112;
      spots.push({ id, kind: 'worker', x, y: TALL_TOP + Math.floor(i / 3) * tallRow(n), r: 26 });
    });
    return spots;
  }
  const { W, H } = VIEW;
  const spots: Spot[] = [
    { id: youId, kind: 'you', x: 0.14 * W, y: CY, r: 30 },
    { id: leadId, kind: 'lead', x: 0.5 * W, y: CY, r: 40 },
  ];
  // Labels hang below the nodes, so a node and its label need a column to themselves: up to three fit on one arc. With
  // more, workers stand in columns of two, each column one label-width from the next, so no label meets another node.
  if (n > 3) {
    const cols = Math.ceil(n / 2);
    const r = n <= 6 ? 28 : 24;
    const x0 = 0.6 * W;
    const x1 = W - 40;
    // Two columns stand well apart, so the lines to the far one pass under the names in the near one.
    const pitch = Math.min(cols === 2 ? 240 : 140, (x1 - x0) / (cols - 1));
    // The columns nearest the lead stand furthest apart and the outer ones closer, so a line to an outer node passes
    // between the nodes of the columns before it. Even the closest pair leaves a band between the two for a bubble.
    const near = Math.min(H - 4 - 40 - r - CY, 92);
    const far = Math.min(near, 80);
    const rise = (c: number) => near - (cols > 1 ? ((near - far) * c) / (cols - 1) : 0);
    workerIds.forEach((id, i) => {
      const alone = i === n - 1 && n % 2 === 1;
      spots.push({
        id,
        kind: 'worker',
        x: x0 + Math.floor(i / 2) * pitch,
        y: alone ? CY : CY + (i % 2 === 0 ? -rise(Math.floor(i / 2)) : rise(Math.floor(i / 2))),
        r,
      });
    });
    return spots;
  }
  const r = 32;
  const at = workerIds.map((id, i) => {
    const ry = Math.min(0.38 * H, (H - CY - r - 42) / Math.sin(SPREAD));
    const a = n === 1 ? 0 : -SPREAD + (2 * SPREAD * i) / (n - 1);
    return { id, x: 0.5 * W + 0.34 * W * Math.cos(a), y: CY + ry * Math.sin(a) };
  });
  for (const w of at) spots.push({ ...w, kind: 'worker', r });
  return spots;
}

const toward = (a: Spot, p: Point, pad = GAP): Point => {
  const dx = p.x - a.x;
  const dy = p.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  return { x: a.x + (dx / d) * (a.r + pad), y: a.y + (dy / d) * (a.r + pad) };
};

export interface LinkShape {
  d: string;
  from: Point;
  to: Point;
}

/** The line between two nodes, from the edge of one to the edge of the other. A curved one bows away from the lead. */
export function linkShape(a: Spot, b: Spot, bowFrom?: Point): LinkShape {
  if (!bowFrom) {
    const from = toward(a, b);
    const to = toward(b, a);
    return { d: `M ${r2(from.x)} ${r2(from.y)} L ${r2(to.x)} ${r2(to.y)}`, from, to };
  }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const out = Math.hypot(mid.x - bowFrom.x, mid.y - bowFrom.y) || 1;
  const c = {
    x: mid.x + ((mid.x - bowFrom.x) / out) * 70,
    y: mid.y + ((mid.y - bowFrom.y) / out) * 70,
  };
  const from = toward(a, c);
  const to = toward(b, c);
  return {
    d: `M ${r2(from.x)} ${r2(from.y)} Q ${r2(c.x)} ${r2(c.y)} ${r2(to.x)} ${r2(to.y)}`,
    from,
    to,
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The box a node's label takes, for checking that no line runs through it. `half` is half the width of its text. */
export const labelBox = (s: Spot, half = 36): Box => ({
  x0: s.x - half,
  x1: s.x + half,
  y0: s.y + s.r + 2,
  y1: s.y + s.r + 40,
});

/** The ring around a node is drawn this far outside it. */
const RING = 5;
const nodeBox = (s: Spot): Box => ({
  x0: s.x - s.r - RING,
  x1: s.x + s.r + RING,
  y0: s.y - s.r - RING,
  y1: s.y + s.r + RING,
});
const meet = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** The length of a bubble's tail, and the least room between its corner and the tail. */
export const TAIL = 8;
const CORNER = 14;
const EDGE = 3;

/** Which side of its speaker a bubble is on; its tail is on the side that faces them. */
export type BubbleSide = 'above' | 'below' | 'left' | 'right';
export interface BubblePlace {
  x: number;
  y: number;
  side: BubbleSide;
  /** Where the tail points. */
  tip: Point;
}

/**
 * Where a speech bubble of this size sits: over its speaker when there is room, else moved along, beside or under them,
 * so it covers no one's circle, name or backend, and always inside the stage. `spots` is everyone on the stage and
 * `half` half the width of a node's label.
 */
export function bubbleAt(
  s: Spot,
  w: number,
  h: number,
  view: View = VIEW,
  spots: readonly Spot[] = [s],
  half: (s: Spot) => number = () => 36,
): BubblePlace {
  const { W, H } = view;
  const taken = spots.flatMap((o) => [nodeBox(o), labelBox(o, half(o))]);
  const inside = (v: number, size: number, max: number) =>
    Math.min(max - EDGE - size, Math.max(EDGE, v));
  const under = s.y + s.r + 42;
  let best: BubblePlace | undefined;
  let cost = Infinity;
  const consider = (side: BubbleSide, x: number, y: number, tip: Point, price: number) => {
    if (price >= cost || x < EDGE || y < EDGE || x + w > W - EDGE || y + h > H - EDGE) return;
    const box = { x0: x, y0: y, x1: x + w, y1: y + h };
    if (taken.some((o) => meet(box, o))) return;
    best = { x, y, side, tip };
    cost = price;
  };
  // Over or under: centred if it can be, else moved along as far as the tail still reaches.
  const reach = Math.max(0, w / 2 - CORNER);
  const top = s.y - s.r - RING - 1;
  for (let step = 0; step <= 24; step++)
    for (const dir of step ? [-1, 1] : [1]) {
      const move = (dir * step * reach) / 24;
      const x = s.x - w / 2 + move;
      const off = Math.abs(move);
      for (let lift = 0; lift <= 24; lift += 4)
        consider('above', x, top - TAIL - h - lift, { x: s.x, y: top }, off + lift * 3);
      for (let drop = 0; drop <= 24; drop += 4)
        consider('below', x, under + TAIL + drop, { x: s.x, y: under }, off + 60 + drop * 3);
    }
  // Beside: level with the speaker, or a little higher or lower.
  const drop = Math.max(0, h / 2 - CORNER);
  for (let step = -6; step <= 6; step++) {
    const y = inside(s.y - h / 2 + (step * drop) / 6, h, H);
    if (s.y < y + CORNER - 1 || s.y > y + h - CORNER + 1) continue;
    const by = Math.abs(step) + 90;
    const l = s.x - s.r - RING - 1;
    const r = s.x + s.r + RING + 1;
    consider('left', l - TAIL - w, y, { x: l, y: s.y }, by);
    consider('right', r + TAIL, y, { x: r, y: s.y }, by);
  }
  if (best) return best;
  // A crowd past six can leave no free place: then over the speaker, or under them when there is no room above.
  const above = top - TAIL - h;
  const x = inside(s.x - w / 2, w, W);
  return above >= EDGE
    ? { x, y: above, side: 'above', tip: { x: s.x, y: top } }
    : { x, y: inside(under + TAIL, h, H), side: 'below', tip: { x: s.x, y: under } };
}
