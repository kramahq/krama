import { cn } from '@/lib/cn';
import {
  bubbleAt,
  labelBox,
  layoutStage,
  linkShape,
  viewFor,
  type BubblePlace,
  type Spot,
  type View,
} from '@/lib/stage-layout';
import {
  STATE_LABEL,
  YOU,
  backendLabel,
  bubbleText,
  describeStage,
  stateOf,
  statesAt,
  truncate,
  type Beat,
  type StageModel,
} from '@/lib/stage';
import { useNarrow, useReducedMotion } from './use-now';

/** "Writer" is "W", "Code Reviewer" is "CR". */
export function initials(label: string): string {
  const letters = label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase());
  return letters.join('') || '?';
}

/** Who is talking to whom, and in what tone, at this beat. */
function talking(
  beat: Beat | undefined,
): { from: string; to: string; tone: 'info' | 'warn' } | undefined {
  if (!beat?.to) return undefined;
  if (!['ask', 'handback', 'need_you', 'you_answered', 'you_asked', 'note'].includes(beat.kind))
    return undefined;
  return { from: beat.from, to: beat.to, tone: beat.kind === 'need_you' ? 'warn' : 'info' };
}

/** A bubble's words on at most two lines. */
function wrap(text: string, per = 30): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && (line + ' ' + word).length > per) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.slice(0, 2);
}

/** The path of a bubble's tail, from the edge that faces the speaker to its point, and the seam it hides on that edge. */
function tail(
  { x, y, side, tip }: BubblePlace,
  w: number,
  h: number,
): [tail: string, seam: string] {
  const beside = side === 'left' || side === 'right';
  const edge = { above: y + h, below: y, left: x + w, right: x }[side];
  const on = (d: number) => (beside ? `${edge} ${tip.y + d}` : `${tip.x + d} ${edge}`);
  return [`M ${on(-6)} L ${tip.x} ${tip.y} L ${on(6)}`, `M ${on(-5)} L ${on(5)}`];
}

function Bubble({
  spot,
  text,
  tone,
  view,
  spots,
  half,
}: {
  spot: Spot;
  text: string;
  tone: 'info' | 'warn';
  view: View;
  spots: readonly Spot[];
  half: (s: Spot) => number;
}) {
  const lines = wrap(text);
  const w = Math.max(...lines.map((l) => l.length)) * 6.6 + 22;
  const h = lines.length * 16 + 12;
  const at = bubbleAt(spot, w, h, view, spots, half);
  const [point, seam] = tail(at, w, h);
  return (
    <g className="stage-bubble" data-tone={tone}>
      <path className="stage-bubble-box" d={point} />
      <rect className="stage-bubble-box" x={at.x} y={at.y} width={w} height={h} rx={9} />
      <path className="stage-bubble-seam" d={seam} />
      {lines.map((l, i) => (
        <text key={i} className="stage-bubble-text" x={at.x + 11} y={at.y + 18 + i * 16}>
          {l}
        </text>
      ))}
    </g>
  );
}

export interface StageProps {
  model: StageModel;
  /** The beat on show (-1: none yet). */
  index: number;
  selected?: string | null;
  onSelect: (id: string) => void;
}

/**
 * The team at work, read left to right: You, the lead, the others. The picture is an SVG for the eye (role="img", with a
 * title that says the same in words); each node is also a real button laid over it, so a keyboard and a screen reader can
 * reach it. Motion is CSS, in styles.css, except the dots that travel along a line, which are drawn only when motion is
 * welcome.
 */
export function Stage({ model, index, selected, onSelect }: StageProps) {
  const reduced = useReducedMotion();
  const narrow = useNarrow();
  const states = statesAt(model, index);
  const beat = index >= 0 ? model.beats[index] : undefined;
  const talk = talking(beat);
  const lead = model.agents.find((a) => a.lead)!;
  const workerIds = model.agents.filter((a) => !a.lead).map((a) => a.id);
  const spots = layoutStage(lead.id, YOU, workerIds, narrow);
  const view = viewFor(workerIds.length, narrow);
  const { W, H } = view;
  const at = (id: string) => spots.find((s) => s.id === id);
  const leadSpot = at(lead.id)!;
  const title = `Your team. ${describeStage(model, index)}${beat ? ` Now: ${beat.caption}` : ''}`;
  const nameOf = (id: string) =>
    truncate(id === YOU ? 'You' : (model.agents.find((a) => a.id === id)?.label ?? id), 16);
  const markOf = (id: string) =>
    truncate(backendLabel(model.agents.find((a) => a.id === id)?.backend) ?? '', 18);
  /** Half the width of what is written under a node, a little over. */
  const half = (s: Spot) =>
    Math.max(24, nameOf(s.id).length * 3.6 + 3, markOf(s.id).length * 3.7 + 3);
  const say = bubbleText(beat);
  const speaker = beat ? at(beat.from) : undefined;

  return (
    // The stage area of the Live view's card: the card itself is drawn by the view around it.
    <div className="px-3 py-4 md:px-6">
      <div
        className="stage relative mx-auto"
        style={{
          width: narrow ? 'min(100%, 420px)' : 'min(100%, calc(clamp(240px, 38vh, 380px) * 3))',
          aspectRatio: `${W} / ${H}`,
        }}
        data-testid="stage"
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={title}
          className="absolute inset-0 size-full"
        >
          <title>{title}</title>
          {model.links.map(([a, b]) => {
            const sa = at(a);
            const sb = at(b);
            if (!sa || !sb) return null;
            const flowing =
              talk && ((talk.from === a && talk.to === b) || (talk.from === b && talk.to === a));
            // The dashes and dots travel along the path, so draw it from the one who speaks to the one who listens.
            const reverse = !!flowing && talk.from === b;
            const bow = a !== lead.id && b !== lead.id && a !== YOU && b !== YOU;
            const shape = reverse
              ? linkShape(sb, sa, bow ? leadSpot : undefined)
              : linkShape(sa, sb, bow ? leadSpot : undefined);
            const youLine = a === YOU || b === YOU;
            const waiting = youLine && stateOf(states, YOU) === 'waiting';
            const failed = [a, b].some((id) => id !== YOU && stateOf(states, id) === 'failed');
            const tone = flowing ? talk.tone : waiting ? 'warn' : failed ? 'bad' : 'plain';
            return (
              <g key={`${a}>${b}`}>
                <path
                  d={shape.d}
                  className="stage-line"
                  data-tone={tone}
                  data-talking={flowing ? 'true' : undefined}
                  data-pulse={!flowing && waiting ? 'true' : undefined}
                />
                {flowing &&
                  !reduced &&
                  [0, 0.5, 1].map((delay) => (
                    <circle key={delay} className="stage-dot" data-tone={tone} r={3.6} opacity={0}>
                      <animateMotion
                        dur="1.5s"
                        begin={`${delay}s`}
                        repeatCount="indefinite"
                        path={shape.d}
                      />
                      <animate
                        attributeName="opacity"
                        values="0;1;1;0"
                        keyTimes="0;0.15;0.85;1"
                        dur="1.5s"
                        begin={`${delay}s`}
                        repeatCount="indefinite"
                      />
                    </circle>
                  ))}
              </g>
            );
          })}
          {spots.map((s, i) => {
            const m = model.agents.find((a) => a.id === s.id);
            const you = s.kind === 'you';
            const st = stateOf(states, s.id);
            const speaking = !!talk && (talk.from === s.id || talk.to === s.id);
            const label = you ? 'You' : (m?.label ?? s.id);
            const sleeping = !you && s.kind === 'lead' && st === 'sleeping';
            return (
              <g
                key={s.id}
                className={cn('stage-node', you && 'stage-you')}
                data-state={st}
                data-talking={speaking ? 'true' : undefined}
                data-selected={selected === s.id ? 'true' : undefined}
                style={{ animationDelay: `${i * 70}ms` }}
              >
                <g className="stage-body" key={st}>
                  {you ? (
                    <>
                      <rect
                        className="stage-halo"
                        x={s.x - s.r - 4}
                        y={s.y - s.r - 4}
                        width={2 * s.r + 8}
                        height={2 * s.r + 8}
                        rx={18}
                      />
                      <rect
                        className="stage-disc"
                        x={s.x - s.r}
                        y={s.y - s.r}
                        width={2 * s.r}
                        height={2 * s.r}
                        rx={14}
                      />
                      <circle className="stage-person" cx={s.x} cy={s.y - 7} r={7} />
                      <path
                        className="stage-person"
                        d={`M ${s.x - 13} ${s.y + 15} a 13 11 0 0 1 26 0`}
                      />
                    </>
                  ) : (
                    <>
                      <circle className="stage-halo" cx={s.x} cy={s.y} r={s.r + 4} />
                      <circle className="stage-disc" cx={s.x} cy={s.y} r={s.r} />
                      <text
                        className="stage-initials"
                        x={s.x}
                        y={s.y - (st === 'working' ? 3 : 0)}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize={s.r * 0.66}
                      >
                        {initials(label)}
                      </text>
                    </>
                  )}
                  {st === 'working' &&
                    [-7, 0, 7].map((dx, k) => (
                      <circle
                        key={k}
                        className="stage-type"
                        cx={s.x + dx}
                        cy={s.y + s.r * 0.52}
                        r={2}
                        style={{ animationDelay: `${k * 150}ms` }}
                      />
                    ))}
                  {st === 'done' && (
                    <g transform={`translate(${s.x + s.r * 0.72} ${s.y - s.r * 0.72})`}>
                      <circle className="stage-badge" r={11} data-tone="ok" />
                      <path className="stage-check" pathLength={1} d="M -5 0.5 L -1.5 4 L 5 -3.5" />
                    </g>
                  )}
                  {st === 'failed' && (
                    <g transform={`translate(${s.x + s.r * 0.72} ${s.y - s.r * 0.72})`}>
                      <circle className="stage-badge" r={11} data-tone="bad" />
                      <path className="stage-cross" d="M -4 -4 L 4 4 M 4 -4 L -4 4" />
                    </g>
                  )}
                </g>
                {sleeping && (
                  <>
                    <path
                      className="stage-moon"
                      d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"
                      transform={`translate(${s.x + s.r * 0.5} ${s.y - s.r - 14}) scale(1)`}
                    />
                    {[0, 1, 2].map((k) => (
                      <text
                        key={k}
                        className="stage-z"
                        x={s.x + s.r * 0.5 + 26 + k * 7}
                        y={s.y - s.r - 8}
                        style={{ animationDelay: `${k * 1.2}s` }}
                      >
                        z
                      </text>
                    ))}
                  </>
                )}
                <text className="stage-label" x={s.x} y={s.y + s.r + 17} textAnchor="middle">
                  {truncate(label, 16)}
                </text>
                {!you && backendLabel(m?.backend) && (
                  <text className="stage-mark" x={s.x} y={s.y + s.r + 31} textAnchor="middle">
                    {truncate(backendLabel(m?.backend)!, 18)}
                  </text>
                )}
              </g>
            );
          })}
          {beat && speaker && say && (
            <Bubble
              key={beat.id}
              spot={speaker}
              view={view}
              spots={spots}
              half={half}
              text={say}
              tone={beat.kind === 'need_you' ? 'warn' : 'info'}
            />
          )}
        </svg>

        {spots.map((s) => {
          const m = model.agents.find((a) => a.id === s.id);
          const label = s.id === YOU ? 'You' : (m?.label ?? s.id);
          const st = stateOf(states, s.id);
          const name =
            s.id === YOU
              ? `${label}, ${st === 'waiting' ? 'needed' : 'not needed right now'}`
              : `${label}, ${STATE_LABEL[st]}`;
          const box = labelBox(s);
          return (
            <button
              key={s.id}
              type="button"
              aria-label={name}
              aria-pressed={selected === s.id}
              title={
                s.id === YOU
                  ? 'You'
                  : [
                      m?.label,
                      m?.role !== 'orchestrator' ? m?.role : undefined,
                      backendLabel(m?.backend),
                      m?.model,
                    ]
                      .filter(Boolean)
                      .join(', ')
              }
              onClick={() => onSelect(s.id)}
              className="stage-hit absolute rounded-2xl"
              style={{
                left: `${((s.x - 40) / W) * 100}%`,
                width: `${(80 / W) * 100}%`,
                top: `${((s.y - s.r - 4) / H) * 100}%`,
                height: `${((box.y1 - (s.y - s.r - 4)) / H) * 100}%`,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
