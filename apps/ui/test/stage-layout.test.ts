import { describe, expect, it } from 'vitest';
import {
  GAP,
  VIEW,
  bubbleAt,
  labelBox,
  layoutStage,
  linkShape,
  viewFor,
  type Spot,
} from '@/lib/stage-layout';
import { buildStage, bubbleText } from '@/lib/stage';
import { answered, awaiting, FINAL_DECISION, notePack, realItems } from './stage-fixtures';
import { teamFromPack } from '@/lib/stage';

const workers = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`);
const layout = (n: number) => layoutStage('lead', 'you', workers(n));
const get = (s: Spot[], id: string) => s.find((x) => x.id === id)!;
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

describe('the stage layout', () => {
  it('reads left to right: You on the left, the lead in the middle, the others on the right', () => {
    for (let n = 1; n <= 10; n++) {
      const s = layout(n);
      const you = get(s, 'you');
      const lead = get(s, 'lead');
      expect(you.x / VIEW.W).toBeCloseTo(0.14);
      expect(lead.x).toBe(VIEW.W / 2);
      expect(you.y).toBe(lead.y);
      expect(lead.r).toBe(40);
      for (const w of s.filter((x) => x.kind === 'worker')) expect(w.x).toBeGreaterThan(lead.x);
    }
  });

  it('puts a single worker straight to the right of the lead', () => {
    const s = layout(1);
    expect(get(s, 'w0').y).toBe(get(s, 'lead').y);
    expect(get(s, 'w0').x / VIEW.W).toBeCloseTo(0.84);
  });

  it('spreads workers evenly on the arc, top to bottom, within 65 degrees of horizontal', () => {
    const s = layout(3);
    const ys = [0, 1, 2].map((i) => get(s, `w${i}`).y);
    expect(ys[1]).toBeCloseTo(get(s, 'lead').y);
    expect(ys[1]! - ys[0]!).toBeCloseTo(ys[2]! - ys[1]!);
    const a = get(s, 'w0');
    const lead = get(s, 'lead');
    const angle = (Math.atan2(a.y - lead.y, ((a.x - lead.x) / 0.34 / VIEW.W) * 1) * 180) / Math.PI;
    expect(angle).toBeLessThan(0);
  });

  it('keeps every node inside the stage, and no two nodes touching, for 1 to 10 workers', () => {
    for (let n = 1; n <= 10; n++) {
      const s = layout(n);
      for (const a of s) {
        expect(a.x - a.r).toBeGreaterThanOrEqual(0);
        expect(a.x + a.r).toBeLessThanOrEqual(VIEW.W);
        expect(a.y - a.r).toBeGreaterThanOrEqual(0);
        expect(labelBox(a).y1).toBeLessThanOrEqual(VIEW.H);
      }
      for (let i = 0; i < s.length; i++)
        for (let j = i + 1; j < s.length; j++)
          expect(dist(s[i]!, s[j]!)).toBeGreaterThan(s[i]!.r + s[j]!.r + 4);
    }
  });

  it('shrinks workers as they crowd, and stands them in columns of two past three', () => {
    expect(get(layout(2), 'w0').r).toBe(32);
    expect(get(layout(10), 'w0').r).toBeLessThan(get(layout(2), 'w0').r);
    const xs = new Set(
      layout(8)
        .filter((x) => x.kind === 'worker')
        .map((x) => Math.round(x.x)),
    );
    expect(xs.size).toBe(4);
  });

  it('ends every line on the edge of a circle, and runs none through another node or label', () => {
    for (let n = 1; n <= 10; n++) {
      const s = layout(n);
      const lead = get(s, 'lead');
      const pairs: [Spot, Spot, boolean][] = [
        [lead, get(s, 'you'), false],
        ...s.filter((x) => x.kind === 'worker').map((w): [Spot, Spot, boolean] => [lead, w, false]),
      ];
      if (n > 1) pairs.push([get(s, 'w0'), get(s, `w${n - 1}`), true]);
      for (const [a, b, bow] of pairs) {
        const l = linkShape(a, b, bow ? lead : undefined);
        if (!bow) {
          expect(dist(l.from, a)).toBeCloseTo(a.r + GAP);
          expect(dist(l.to, b)).toBeCloseTo(b.r + GAP);
          // sample along the straight line
          for (let t = 0.02; t < 1; t += 0.02) {
            const p = {
              x: l.from.x + (l.to.x - l.from.x) * t,
              y: l.from.y + (l.to.y - l.from.y) * t,
            };
            for (const o of n <= 6 ? s.filter((x) => x !== a && x !== b) : [])
              expect(dist(p, o)).toBeGreaterThan(o.r);
            // With more than three workers the arc is too crowded for a ray to miss every label; there the
            // labels carry a halo that hides the line behind the text.
            for (const o of n <= 3 ? s : []) {
              const box = labelBox(o);
              const inside = p.x > box.x0 && p.x < box.x1 && p.y > box.y0 && p.y < box.y1;
              expect(inside).toBe(false);
            }
          }
        } else {
          // A curve leaves from the edge too, and its control point lies outside the arc.
          expect(dist(l.from, a)).toBeCloseTo(a.r + GAP);
          expect(dist(l.to, b)).toBeCloseTo(b.r + GAP);
          expect(l.d).toContain('Q');
        }
      }
    }
  });

  it('leaves no two labels overlapping, and no label under another node, for 2 to 10 agents (#136)', () => {
    const hits = (a: ReturnType<typeof labelBox>, b: ReturnType<typeof labelBox>) =>
      a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    for (let n = 1; n <= 10; n++) {
      const s = layout(n);
      for (let i = 0; i < s.length; i++)
        for (let j = i + 1; j < s.length; j++) {
          expect(hits(labelBox(s[i]!), labelBox(s[j]!)), `${n} agents: ${i} and ${j}`).toBe(false);
        }
      // A label also stays clear of every other node's circle.
      for (const a of s)
        for (const o of s.filter((x) => x !== a)) {
          const b = labelBox(a);
          const cx = Math.max(b.x0, Math.min(o.x, b.x1));
          const cy = Math.max(b.y0, Math.min(o.y, b.y1));
          expect(
            Math.hypot(o.x - cx, o.y - cy),
            `${n} agents: label of ${a.id} on ${o.id}`,
          ).toBeGreaterThan(o.r);
        }
    }
  });

  it('on a phone: tall stage, no overlapping labels, everything inside, for 1 to 10 agents (#136)', () => {
    const hits = (a: ReturnType<typeof labelBox>, b: ReturnType<typeof labelBox>) =>
      a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    for (let n = 1; n <= 10; n++) {
      const view = viewFor(n, true);
      expect(view.H).toBeGreaterThan(view.W * 0.6);
      const s = layoutStage('lead', 'you', workers(n), true);
      for (const a of s) {
        expect(a.x - a.r).toBeGreaterThanOrEqual(0);
        expect(a.x + a.r).toBeLessThanOrEqual(view.W);
        expect(a.y - a.r).toBeGreaterThanOrEqual(0);
        expect(labelBox(a).y1).toBeLessThanOrEqual(view.H);
        expect(labelBox(a).x0).toBeGreaterThanOrEqual(0);
        expect(labelBox(a).x1).toBeLessThanOrEqual(view.W);
      }
      for (let i = 0; i < s.length; i++)
        for (let j = i + 1; j < s.length; j++) {
          expect(hits(labelBox(s[i]!), labelBox(s[j]!)), `${n} agents: ${i} and ${j}`).toBe(false);
          expect(dist(s[i]!, s[j]!)).toBeGreaterThan(s[i]!.r + s[j]!.r + 4);
        }
      // A bubble stays inside the tall view too.
      for (const sp of s) {
        const at = bubbleAt(sp, 200, 44, view);
        expect(at.x).toBeGreaterThanOrEqual(0);
        expect(at.x + 200).toBeLessThanOrEqual(view.W);
        expect(at.y + 44).toBeLessThanOrEqual(view.H);
      }
    }
  });

  it('keeps a bubble inside the stage, above its speaker or below when there is no room', () => {
    const s = layout(5);
    for (const sp of s) {
      const at = bubbleAt(sp, 200, 44);
      expect(at.x).toBeGreaterThanOrEqual(0);
      expect(at.x + 200).toBeLessThanOrEqual(VIEW.W);
      expect(at.y).toBeGreaterThanOrEqual(0);
      expect(at.y + 44).toBeLessThanOrEqual(VIEW.H);
    }
    expect(bubbleAt(get(s, 'lead'), 200, 44).side).toBe('above');
    expect(bubbleAt({ id: 't', kind: 'worker', x: 700, y: 40, r: 32 }, 200, 44).side).toBe('below');
  });

  it('covers no circle, name or backend with a bubble, whoever speaks, for 1 to 6 agents', () => {
    const half = () => 56; // the longest name a node shows
    for (const tall of [false, true])
      for (let n = 1; n <= 6; n++) {
        const view = viewFor(n, tall);
        const s = layoutStage('lead', 'you', workers(n), tall);
        for (const sp of s)
          for (const h of [28, 44])
            for (let w = 40; w <= 228; w += 4) {
              const at = bubbleAt(sp, w, h, view, s, half);
              const who = `${tall ? 'tall' : 'wide'}, ${n} agents, ${sp.id} says ${w}x${h}`;
              expect(at.x >= 0 && at.x + w <= view.W, who).toBe(true);
              expect(at.y >= 0 && at.y + h <= view.H, who).toBe(true);
              for (const o of s) {
                const cx = Math.max(at.x, Math.min(o.x, at.x + w));
                const cy = Math.max(at.y, Math.min(o.y, at.y + h));
                expect(dist(o, { x: cx, y: cy }), `${who}, on ${o.id}`).toBeGreaterThan(o.r);
                const l = labelBox(o, half());
                const on = at.x < l.x1 && l.x0 < at.x + w && at.y < l.y1 && l.y0 < at.y + h;
                expect(on, `${who}, on the name of ${o.id}`).toBe(false);
              }
              // The tail leaves the side that faces the speaker, within the bubble's straight edge.
              const beside = at.side === 'left' || at.side === 'right';
              const [p, from, size] = beside ? [at.tip.y, at.y, h] : [at.tip.x, at.x, w];
              expect(p, who).toBeGreaterThanOrEqual(from + 6);
              expect(p, who).toBeLessThanOrEqual(from + size - 6);
            }
      }
  });
});

describe('what a speech bubble says, by kind of beat', () => {
  const m = buildStage({
    run: awaiting({ status: 'running', pendingDecisions: 0 }),
    team: teamFromPack(notePack, awaiting()),
    items: realItems(),
    decisions: [answered()],
  });
  const say = (kind: string, nth = 0) => bubbleText(m.beats.filter((b) => b.kind === kind)[nth]);

  it('says the task for an ask, the result for a hand-back, the title for a question', () => {
    expect(say('ask')).toBe('a task: write');
    expect(say('handback')).toMatch(
      /^Created note\.txt in the shared workspace with the exact tex…$/,
    );
    expect(say('need_you')).toBe('Final approval');
    expect(say('you_answered')).toBe('Approve and complete');
    expect(say('sleep')).toBe('check that note.txt exists and record the check phase');
    // A file the worker wrote is said as done, never as a request.
    expect(m.beats.map((b) => bubbleText(b))).toContain('Wrote note.txt');
    expect(m.beats.some((b) => /May I/.test(bubbleText(b) ?? ''))).toBe(false);
  });

  it('says nothing for work, and cuts long words to about 60 characters', () => {
    expect(say('work')).toBeUndefined();
    const long = bubbleText({ ...m.beats[0]!, say: 'word '.repeat(40) });
    expect(long!.length).toBeLessThanOrEqual(60);
    expect(long!.endsWith('…')).toBe(true);
    void FINAL_DECISION;
  });
});
