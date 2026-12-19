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
const TALL_TOP = 232;
const TALL_ROW = 100;
export const tallView = (workers: number): View => ({
  W: TALL_W,
  H: TALL_TOP + Math.max(0, Math.ceil(workers / 3) - 1) * TALL_ROW + 26 + 40 + 14,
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
      spots.push({ id, kind: 'worker', x, y: TALL_TOP + Math.floor(i / 3) * TALL_ROW, r: 26 });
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
    const pitch = Math.min(140, (x1 - x0) / (cols - 1));
    // The columns nearest the lead stand furthest apart and the outer ones closer, so a line to an outer node passes
    // between the nodes of the columns before it.
    const near = Math.min(H - 4 - 40 - r - CY, 92);
    const far = r + 22;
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

/** The box a node's label takes, for checking that no line runs through it. */
export const labelBox = (s: Spot) => ({
  x0: s.x - 36,
  x1: s.x + 36,
  y0: s.y + s.r + 2,
  y1: s.y + s.r + 40,
});

/** Where a speech bubble of this size sits: above its speaker, below when there is no room, always inside the stage. */
export function bubbleAt(
  s: Spot,
  w: number,
  h: number,
  view: View = VIEW,
): { x: number; y: number; below: boolean } {
  const { W, H } = view;
  const x = Math.min(W - 6 - w, Math.max(6, s.x - w / 2));
  const above = s.y - s.r - 12 - h;
  if (above >= 4) return { x, y: above, below: false };
  const below = s.y + s.r + 46;
  return { x, y: Math.min(below, H - 4 - h), below: true };
}
