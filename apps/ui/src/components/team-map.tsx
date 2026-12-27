import { Plus, X } from 'lucide-react';
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/cn';
import {
  pictureOf,
  rowsOf,
  sharedSetup,
  type MapNode,
  type TeamMapAgent,
  type TeamPicture,
} from '@/lib/team-map';
import { AgentDisc } from './agent-disc';
import { RichText } from './text';
import { Fact, IconButton, RoleChip, Skeleton } from './ui/primitives';

const SIZE = {
  normal: { lead: 72, disc: 56, min: 104, cell: 136, atLeast: 3 },
  compact: { lead: 48, disc: 40, min: 80, cell: 104, atLeast: 3 },
} as const;
type Size = keyof typeof SIZE;

/** The room a line takes on each side of the discs when it has to go round to a second row. */
const GUTTER = 12;
/** The room there is where it is not known: before the first measure, or without a layout. */
const USUAL = 7 * SIZE.normal.min;

/** How many of `n` discs go in a row: all of them when they fit, otherwise less the room for the line round to the next. */
function perRow(n: number, width: number, size: Size): number {
  const { min, atLeast } = SIZE[size];
  if (n * min <= width) return n;
  return Math.max(atLeast, Math.floor((width - 2 * GUTTER) / min));
}

/** The width of an element in pixels, kept right while it is resized. */
function useWidth() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(USUAL);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [box, width] as const;
}

/** Arrow keys go to the disc beside, above or below the one in focus, as they lie on the screen. */
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const discs = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-disc]')];
  const at = discs.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  e.preventDefault();
  const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
  let to: HTMLElement | undefined =
    e.key === 'Home' ? discs[0] : e.key === 'End' ? discs.at(-1) : discs[at + (back ? -1 : 1)];
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const here = discs[at]!.getBoundingClientRect();
    const middle = here.left + here.width / 2;
    const other = discs
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => (back ? r.bottom <= here.top + 1 : r.top >= here.bottom - 1))
      .map(({ el, r }) => ({
        el,
        far: Math.abs(r.top - here.top) * 10 + Math.abs(r.left + r.width / 2 - middle),
      }))
      .sort((a, b) => a.far - b.far)[0];
    // Without a layout there is nothing above or below: the order they are read in is the next best.
    to = other?.el ?? (here.width > 0 ? undefined : to);
  }
  to?.focus();
}

export interface TeamMapProps {
  agents: readonly TeamMapAgent[];
  /** `compact` for a narrow side column. */
  size?: Size;
  /** The chosen agent, when the screen keeps it itself. `null`: none. */
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  /** What a person can do with an agent, under its detail. */
  actions?: (agent: MapNode) => ReactNode;
  /** Draws a last "+" in each group, for one more agent that `caller` can call. */
  onAdd?: (caller: string) => void;
  className?: string;
}

/**
 * A team as a picture: the lead, under it the agents it calls, and theirs below. Choosing a disc opens one inset with
 * what that agent does, when it is called and what it runs on; nothing else about an agent is on the screen until then.
 *
 * The lines are borders of the cells themselves, so they are right at any width. The lead's name stands over its disc
 * and the others' under theirs: no line ever has to pass a name to reach a disc.
 */
export function TeamMap({
  agents,
  size = 'normal',
  selected,
  onSelect,
  actions,
  onAdd,
  className,
}: TeamMapProps) {
  const [own, setOwn] = useState<string | null>(null);
  const [box, width] = useWidth();
  const id = useId();
  const picture = useMemo(() => pictureOf(agents), [agents]);
  const { nodes, lead, loose } = picture;
  const shared = sharedSetup(nodes.values());
  const chosen = nodes.get((selected === undefined ? own : selected) ?? '');
  const choose = (next: string | null) => {
    setOwn(next);
    onSelect?.(next);
  };
  const groups =
    onAdd && lead && picture.groups[0]?.caller !== lead
      ? [{ caller: lead, members: [] }, ...picture.groups]
      : picture.groups;
  const disc = (node: MapNode) => (
    <Disc
      node={node}
      size={size}
      mark={shared ? undefined : node.external ? 'external' : node.runsOn}
      on={chosen?.id === node.id}
      detail={`${id}-detail`}
      onClick={() => choose(chosen?.id === node.id ? null : node.id)}
    />
  );
  const row = (members: readonly string[], lines: boolean, caller?: string) => (
    <Rows
      size={size}
      width={width}
      lines={lines}
      items={[
        ...members.map((m) => ({ key: m, body: disc(nodes.get(m)!) })),
        ...(caller && onAdd
          ? [
              {
                key: '+',
                body: (
                  <AddDisc
                    size={size}
                    caller={nodes.get(caller)!.label}
                    onClick={() => onAdd(caller)}
                  />
                ),
              },
            ]
          : []),
      ]}
    />
  );
  return (
    <div className={cn('flex min-w-0 flex-col gap-3', className)}>
      <div
        ref={box}
        role="group"
        aria-label="Team"
        onKeyDown={moveFocus}
        className="flex min-w-0 flex-col items-center"
      >
        {lead && disc(nodes.get(lead)!)}
        {groups.map((g) => (
          <div key={g.caller} className="flex w-full flex-col items-center">
            {g.caller !== lead && (
              <p className="m-0 mt-2 flex items-center gap-1.5 pb-1 text-xs text-ink2">
                <AgentDisc name={nodes.get(g.caller)!.label} size={20} />
                {nodes.get(g.caller)!.label} calls
              </p>
            )}
            <span aria-hidden className="relative h-5 w-full">
              <span className="absolute left-1/2 h-full w-px bg-line2" />
            </span>
            {row(g.members, true, g.caller)}
          </div>
        ))}
        {loose.length > 0 && (
          <div className="flex w-full flex-col items-center gap-3">
            {lead && (
              <p className="m-0 mt-3 text-[13px] text-ink2">
                Not called by anyone, so{' '}
                {loose.length === 1 ? 'it never starts' : 'they never start'}
              </p>
            )}
            {row(loose, false)}
          </div>
        )}
      </div>
      <p className="m-0 flex flex-wrap justify-center gap-x-4 gap-y-0.5 text-center text-[13px] text-ink2 empty:hidden">
        {shared && (
          <span>
            {nodes.size > 1 ? 'All run on' : 'Runs on'} {shared.runsOn}
            {shared.model && (
              <span className="measured ml-2 text-xs text-ink3">{shared.model}</span>
            )}
            {!shared.sameModel && ', on different models'}
          </span>
        )}
        {!chosen && <span className="text-ink3">Choose an agent to see what it does</span>}
      </p>
      {chosen && (
        <Detail
          key={chosen.id}
          id={`${id}-detail`}
          node={chosen}
          picture={picture}
          compact={size === 'compact'}
          onClose={() => {
            choose(null);
            box.current?.querySelector<HTMLElement>('[data-disc][aria-pressed="true"]')?.focus();
          }}
        >
          {actions?.(chosen)}
        </Detail>
      )}
    </div>
  );
}

/** A group of discs in as many rows as it needs, hung from a rail. */
function Rows({
  items,
  size,
  width,
  lines,
}: {
  items: { key: string; body: ReactNode }[];
  size: Size;
  width: number;
  lines: boolean;
}) {
  const rows = rowsOf(items, perRow(items.length, width, size));
  const many = rows.length > 1;
  const widest = Math.max(...rows.map((r) => r.length));
  const cell = SIZE[size].cell;
  // The line to the next rows runs down the left edge, outside every name.
  const edge = { minWidth: many ? GUTTER : 0 };
  return (
    <div className="w-full" style={{ maxWidth: widest * cell + (many ? 2 * GUTTER : 0) }}>
      {rows.map((r, n) => (
        <div key={r[0]!.key} className="flex">
          <span
            aria-hidden
            style={edge}
            className={cn(
              'flex-1',
              lines && many && 'border-t border-line2',
              lines && n < rows.length - 1 && 'border-l',
            )}
          />
          <ul
            className="m-0 grid shrink-0 list-none p-0"
            style={{
              // Every row has cells of the same width, whatever is left of the room is outside them.
              width: `calc((100% - ${many ? 2 * GUTTER : 0}px) * ${r.length / widest})`,
              gridTemplateColumns: `repeat(${r.length}, minmax(0, 1fr))`,
            }}
          >
            {r.map(({ key, body }, i) => {
              const first = i === 0 && !many;
              const last = i === r.length - 1;
              return (
                <li key={key} className={cn('relative min-w-0 pb-4', lines && 'pt-5')}>
                  {lines && (
                    <>
                      {!(first && last) && (
                        <span
                          aria-hidden
                          className="absolute top-0 border-t border-line2"
                          style={{ left: first ? '50%' : 0, right: last ? 'calc(50% - 1px)' : 0 }}
                        />
                      )}
                      <span
                        aria-hidden
                        className={cn(
                          'absolute left-1/2 w-px bg-line2',
                          // Under the rail; with no rail it goes on from the line above.
                          first && last ? 'top-0 h-5' : 'top-px h-[calc(1.25rem-1px)]',
                        )}
                      />
                    </>
                  )}
                  {body}
                </li>
              );
            })}
          </ul>
          <span aria-hidden style={edge} className="flex-1" />
        </div>
      ))}
    </div>
  );
}

const CELL =
  'group flex w-full flex-col items-center gap-1.5 rounded-2xl border-0 bg-transparent p-0 text-center text-ink';

/** One agent: its disc and its name, as one button. */
function Disc({
  node,
  size,
  mark,
  on,
  detail,
  onClick,
}: {
  node: MapNode;
  size: Size;
  /** What it runs on, when the team does not share it. */
  mark: string | undefined;
  on: boolean;
  detail: string;
  onClick: () => void;
}) {
  const lead = !!node.lead;
  const compact = size === 'compact';
  const under = mark ?? (node.optional ? 'optional' : undefined);
  return (
    <button
      type="button"
      data-disc=""
      aria-pressed={on}
      aria-controls={on ? detail : undefined}
      aria-label={[
        node.label,
        lead && 'lead',
        mark,
        node.optional && 'optional',
        node.wrong && (node.problem ? 'Needs fixing' : node.wrong),
      ]
        .filter(Boolean)
        .join(', ')}
      onClick={onClick}
      className={cn(CELL, lead && 'w-auto max-w-full flex-col-reverse')}
    >
      <span className="relative flex">
        <AgentDisc
          name={node.label}
          size={lead ? SIZE[size].lead : SIZE[size].disc}
          dashed={!!node.external}
          className={cn(
            'font-medium transition-colors duration-150 group-hover:border-ink3',
            node.wrong && !node.problem && 'border-dashed border-bad',
            on && 'border-accent ring-3 ring-accent/30 group-hover:border-accent',
          )}
        />
        {node.wrong && (
          <span
            aria-hidden
            className="absolute top-0 right-0 size-3.5 rounded-full border-2 border-solid bg-bad"
          />
        )}
      </span>
      <span className="flex w-full min-w-0 flex-col px-1">
        <span
          title={node.label}
          className={cn(
            'line-clamp-2 leading-[1.3] font-medium break-words',
            compact ? 'text-xs' : 'text-[13px]',
          )}
        >
          {node.label}
        </span>
        {under && (
          <span className="measured line-clamp-2 text-xs leading-[1.3] break-words text-ink3">
            {under}
          </span>
        )}
      </span>
    </button>
  );
}

function AddDisc({ size, caller, onClick }: { size: Size; caller: string; onClick: () => void }) {
  const px = SIZE[size].disc;
  return (
    <button
      type="button"
      data-disc=""
      aria-label={`Add agent for ${caller} to call`}
      onClick={onClick}
      className={cn(CELL, 'text-ink2 hover:text-ink')}
    >
      <span
        aria-hidden
        className="grid place-items-center rounded-full border-[1.5px] border-dashed border-line2 bg-solid transition-colors duration-150 group-hover:border-ink3"
        style={{ width: px, height: px }}
      >
        <Plus className="size-5" />
      </span>
      <span className={cn('leading-[1.3]', size === 'compact' ? 'text-xs' : 'text-[13px]')}>
        Add agent
      </span>
    </button>
  );
}

/** All there is to read about one agent. */
function Detail({
  id,
  node,
  picture,
  compact,
  onClose,
  children,
}: {
  id: string;
  node: MapNode;
  picture: TeamPicture;
  compact: boolean;
  onClose: () => void;
  children?: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  // On a phone the picture can be longer than the screen, and the detail is under it.
  useLayoutEffect(() => {
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    box.current?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  }, []);
  const label = (a: string) => picture.nodes.get(a)?.label ?? a;
  const called = node.callers.filter((c) => c.hint?.trim());
  const facts: [string, ReactNode][] = [];
  if (node.runsOn) facts.push(['Runs on', node.runsOn]);
  if (node.model) facts.push(['Model', <span className="measured text-[13px]">{node.model}</span>]);
  if (node.tools) facts.push(['Tools', node.tools]);
  if (node.skills) facts.push(['Skills', node.skills]);
  if (node.callers.length > 1)
    facts.push(['Called by', node.callers.map((c) => label(c.id)).join(', ')]);
  // The lead calls everybody the picture hangs from it; for the others it is worth saying.
  if (!node.lead && node.calls.length > 0)
    facts.push(['Calls', node.calls.map((c) => label(c.agent)).join(', ')]);
  if (node.source) facts.push(['Source', node.source]);
  return (
    <section
      ref={box}
      id={id}
      aria-label={node.label}
      className="flex animate-fade scroll-mb-40 flex-col gap-3 well p-4 md:scroll-mb-6"
    >
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 pt-1.5">
          <h3 className="m-0 text-sm font-semibold">{node.label}</h3>
          <RoleChip role={node.id} className="max-w-full truncate" />
        </div>
        <IconButton label="Close" onClick={onClose} className="-mt-1 -mr-1.5">
          <X />
        </IconButton>
      </div>
      {node.wrong && <p className="m-0 text-[13px] text-bad">{node.wrong}</p>}
      {node.description && <RichText text={node.description} className="text-sm [&_p]:m-0" />}
      {called.map((c) => (
        <div key={c.id} className="flex flex-col gap-0.5">
          <span className="label">
            {node.callers.length > 1 ? `Called by ${label(c.id)} when` : 'Called when'}
          </span>
          <RichText text={c.hint!} className="text-[13px] text-ink2 [&_p]:m-0" />
        </div>
      ))}
      {facts.length > 0 && (
        <dl className={cn('m-0 grid grid-cols-2 gap-x-6 gap-y-3', !compact && 'sm:grid-cols-3')}>
          {facts.map(([name, value]) => (
            <Fact key={name} label={name} wrap>
              <span className="[overflow-wrap:anywhere] [word-break:normal]">{value}</span>
            </Fact>
          ))}
        </dl>
      )}
      {children && <div className="flex flex-wrap gap-2 empty:hidden">{children}</div>}
    </section>
  );
}

/** The picture while it loads: a lead and four agents, in grey. */
export function TeamMapSkeleton() {
  return (
    <div className="flex flex-col items-center gap-10 py-4" aria-hidden>
      <Skeleton className="size-18 rounded-full" />
      <div className="flex w-full max-w-lg justify-around">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="size-14 rounded-full max-sm:last:hidden" />
        ))}
      </div>
    </div>
  );
}
