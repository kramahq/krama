/**
 * Where everyone sits on the stage, as a conversation read left to right: You on the left, the lead in the middle, the
 * other agents fanned out on the right. Pure numbers, so the picture can be checked without drawing it.
 */
export const VIEW = { W: 900, H: 300 } as const;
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

export function layoutStage(leadId: string, youId: string, workerIds: readonly string[]): Spot[] {
  const { W, H } = VIEW;
  const n = workerIds.length;
  const spots: Spot[] = [
    { id: youId, kind: 'you', x: 0.14 * W, y: CY, r: 30 },
    { id: leadId, kind: 'lead', x: 0.5 * W, y: CY, r: 40 },
  ];
  // Labels hang below the nodes, so the arc must leave room for them under the lowest node. Nodes shrink until the
  // closest two are clear of each other; more than a few and the arc becomes two, alternating.
  const two = n > 4;
  const place = (r: number) =>
    workerIds.map((id, i) => {
      const ry = Math.min(0.38 * H, (H - CY - r - 42) / Math.sin(SPREAD));
      const a = n === 1 ? 0 : -SPREAD + (2 * SPREAD * i) / (n - 1);
      // The second arc is the first moved left by a fixed step, so alternate nodes stay apart even near the ends.
      const shift = two && i % 2 === 1 ? 0.12 * W : 0;
      return { id, x: 0.5 * W + 0.34 * W * Math.cos(a) - shift, y: CY + ry * Math.sin(a) };
    });
  let r = 32;
  let at = place(r);
  for (let pass = 0; pass < 3; pass++) {
    let close = Infinity;
    for (let i = 0; i < at.length; i++)
      for (let j = i + 1; j < at.length; j++)
        close = Math.min(close, Math.hypot(at[i]!.x - at[j]!.x, at[i]!.y - at[j]!.y));
    const next = Math.max(12, Math.min(32, Math.floor((close - 8) / 2)));
    if (next === r) break;
    r = next;
    at = place(r);
  }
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
export function bubbleAt(s: Spot, w: number, h: number): { x: number; y: number; below: boolean } {
  const { W, H } = VIEW;
  const x = Math.min(W - 6 - w, Math.max(6, s.x - w / 2));
  const above = s.y - s.r - 12 - h;
  if (above >= 4) return { x, y: above, below: false };
  const below = s.y + s.r + 46;
  return { x, y: Math.min(below, H - 4 - h), below: true };
}
